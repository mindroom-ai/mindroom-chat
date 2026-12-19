import {
  MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useStore } from 'jotai';
import { IContent, MatrixClient, RelationType, Room } from 'matrix-js-sdk';
import { Descendant, Editor } from 'slate';
import { BlockType } from '../editor/types';
import {
  isEmptyEditor,
  resetEditor,
  resetEditorHistory,
  restoreEditorContent,
} from '../editor/utils';
import {
  composerOfferAtom,
  getRoomInputDraftKey,
  IReplyDraft,
  isDraftSessionRetained,
  isDetachedComposerBoard,
  restoreTextToDraft,
  roomUploadAtomFamily,
  threadViewVoiceComposersAtom,
  voiceComposerKey,
} from './roomInputDrafts';
import {
  takeSendDraftSnapshot,
  type SendDraftSnapshot,
  type PendingUploadSend,
  type PendingUploadStop,
} from './pendingUploadSend';
import { captureAccountGuard } from './capture/liveCapture';
import { isClientDeactivated } from '../matrix/client/closeClient';
import { getActiveSession } from '../matrix/session/sessions';
import {
  isConfirmedMatrixEventId,
  resolveCanonicalThreadRootId,
} from '../event-store/threads/threadRouteUtils';
import { useAppThreadDraftView, useInConversationView } from '../navigation/conversationView';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isUploadItemReady, TUploadItem, Upload, UploadStatus } from '../matrix/state/upload';
import {
  hasMissingPasteAttachmentForText,
  hasPasteMarkerInText,
  trackedAttachments,
  uploadDraftItems,
  type RoomInputAttachmentAccess,
} from './roomInputAttachmentAccess';
import { isTooLargeError, TUploadContent } from '../matrix/matrix';
import { isSignalBridgeRoom } from '../matrix/bridgeDetection';
import {
  buildLongTextPreview,
  contentBytes,
  MAX_EVENT_CONTENT_BYTES,
} from '../matrix/protocol/longText';
import { uploadLongTextSidecar } from '../matrix/send/longTextSidecarUpload';
import { needsUploadEncryption } from '../matrix/send/roomInputUploadPreparation';
import { discardFailedLocalEcho } from '../matrix/protocol/pendingLocalEcho';
import {
  createRoomInputSendSessionState,
  getSendSessionRelation,
  getSubmissionMarker,
  hasRoomInputSendFailures,
  isRoomInputSendSessionStalled,
  isRoomInputSendSessionUploading,
  resolveRoomInputSendStep,
  RoomInputSendSessionState,
} from './roomInputSendSession';
import { MID_TURN_MODE_KEY } from '../matrix/protocol/midTurn';
import { SUBMISSION_CONTENT_KEY } from '../matrix/protocol/submission';
import type { ThreadModelContent } from '../matrix/protocol/threadModel';
import { isMidTurnMode, type MidTurnMode } from '../preferences/midTurnModes';
import { getRoomMessageSentNotificationEventId } from '../event-store/timeline/roomMessageSent';
import { getMessageRelation, getReplyThreadRootId } from '../matrix/send/composeMessageRelation';
import {
  type ThreadForkRef,
  threadForkContent,
  threadForkDraftId,
} from '../event-store/threads/threadFork';
import { createUploadDraftRecovery } from './recoverUploadDraft';

export const LIFECYCLE_COMPLETE_ACTIVE_SESSION_ERROR =
  'Cannot start a lifecycle-complete send while another session is active.';
export const LIFECYCLE_COMPLETE_UNFINISHED_ERROR =
  'Lifecycle-complete send did not finish within the initiating call.';

type SendSession = RoomInputSendSessionState & {
  room: Room;
  roomId: string;
  threadId: string | undefined;
  forkStart: ForkStart | undefined;
  replyDraft: IReplyDraft | undefined;
  threadingEnabled: boolean;
  textContent?: IContent;
  midTurnMode?: MidTurnMode;
  rootModel?: ThreadModelContent;
  /** The pending row can leave after a partial failure; this snapshot can still be recovered. */
  composerFallback?: SendDraftSnapshot;
  composerContext: ComposerContext;
  replyCleared: boolean;
  signalBridgedRoom: boolean;
  failFast: boolean;
  pending?: PendingUploadSend;
  deferredRoomEventId?: string;
  uploads?: Upload[];
  onUploadSent?: (file: TUploadContent, rootEventId?: string) => void;
  beforeSend?: StartRoomInputSendSessionOptions['beforeSend'];
  onLocalEchoCreated?: StartRoomInputSendSessionOptions['onLocalEchoCreated'];
  onTextConsumed?: StartRoomInputSendSessionOptions['onTextConsumed'];
  /** What the session uses of the composer that started it, taken at Send. */
  composer: SessionComposer;
  /** The thread its root opened (Compact): the session parks for that thread's composer. */
  openedThreadId?: string;
  /** Parking key captured at the press, before the slot or its view can change hands. */
  originParkKey?: string;
};

type ComposerContext = Pick<RoomInputSendContext, 'roomId' | 'threadId'>;

type SessionComposer = {
  accountActive: () => boolean;
  sdkThread: boolean;
  attachments: RoomInputAttachmentAccess;
  buildUploadMessageContent: UseRoomInputSendSessionControllerOptions['buildUploadMessageContent'];
  clearReplyDraft: UseRoomInputSendSessionControllerOptions['clearReplyDraft'];
  /** Puts a caption back: in the editor while it shows `context`, else in its stored draft. */
  restoreText: (context: ComposerContext, fragment: Descendant[]) => void;
  restoreRetainedText: SessionComposer['restoreText'];
  /**
   * Reports a sent room message, only while the composer is mounted and shows `context`: true when
   * that opened the message's thread.
   */
  reportSent: (context: ComposerContext, eventId: string) => boolean;
  /** Whether the composer is mounted and, if given, still shows this draft. */
  showsContext: (context?: ComposerContext) => boolean;
};

/**
 * The sends of one composer: the session going out, the sends queued behind it, and the texts
 * sent beside one that waits for the person. A detached slot can offer its send to a matching
 * idle composer without giving up delivery or its queue.
 */
type SendSlot = {
  session?: SendSession;
  processing?: { phase: 'working' | 'sending' };
  queued: ((stop?: 'dispose') => void)[];
  textsBeside: Promise<void>;
  /** Ends the session's watch of its uploads. */
  stopWatching?: () => void;
  /** The slot has no presenting composer; later sends can offer themselves too. */
  detached?: boolean;
  offerKey?: string;
  /** The current session came from another composer. */
  adopted?: boolean;
  /** Starts a send with the composer holding the slot, for the sends queued in it. */
  start?: (
    options: StartRoomInputSendSessionOptions,
    slot: SendSlot,
    originParkKey: string,
    startAtOrigin: () => Promise<void>
  ) => Promise<void>;
};

/**
 * Reports a sent room message from the session's composer. The thread it opens is marked first:
 * opening it can unmount that composer at once, which parks the session for that thread.
 */
const reportSentFromSession = (session: SendSession, eventId: string) => {
  session.openedThreadId = eventId;
  if (!session.composer.reportSent(session.composerContext, eventId)) {
    session.openedThreadId = undefined;
  }
};

const sentRoomEventId = (
  { replyDraft, threadId }: SendSession,
  eventId: string | undefined,
  relation: IContent['m.relates_to']
) => getRoomMessageSentNotificationEventId({ eventId, relation, replyDraft, threadId });

/**
 * The key of a mounted view of the thread `threadId` opened (`mountedViewKeys`, by
 * `voiceComposerKey`), under its root's ID as sent or as the server confirmed it; none while no
 * view of that thread is there to take a send over.
 */
export const openedThreadParkKey = (
  room: Room,
  roomId: string,
  threadId: string,
  mountedViewKeys: readonly string[]
): string | undefined =>
  [threadId, resolveCanonicalThreadRootId(room, threadId)]
    .map((id) => voiceComposerKey({ roomId, threadId: id, threadView: true }))
    .find((key) => mountedViewKeys.includes(key));

const createSendSlot = (detached?: true): SendSlot => ({
  detached,
  queued: [],
  textsBeside: Promise.resolve(),
});

// Sends are client-scoped even when their boards use different Jotai stores.
type ClientSends = {
  slots: Set<SendSlot>;
  listeners: Set<(finished?: SendSlot) => void>;
};
// Fast Refresh replaces this module while mounted slots and in-flight sends stay alive.
const hotData = import.meta.hot?.data as { sends?: WeakMap<MatrixClient, ClientSends> } | undefined;
const sendsByClient = hotData?.sends ?? new WeakMap<MatrixClient, ClientSends>();
if (hotData) hotData.sends = sendsByClient;
const sendsOf = (mx: MatrixClient): ClientSends => {
  let sends = sendsByClient.get(mx);
  if (!sends) sendsByClient.set(mx, (sends = { slots: new Set(), listeners: new Set() }));
  return sends;
};

const offeredSlot = ({ slots }: ClientSends, key: string | undefined) => {
  if (key === undefined) return undefined;
  for (const slot of slots) if (slot.offerKey === key) return slot;
  return undefined;
};

const sameComposerContext = (a: ComposerContext, b: ComposerContext): boolean =>
  a.roomId === b.roomId && a.threadId === b.threadId;

class BeforeSendRefusedError extends Error {
  constructor() {
    super('The message can no longer go where it was sent.');
  }
}

export type RoomInputSendContext = {
  roomId: string;
  room: Room;
  threadId: string | undefined;
  replyDraft: IReplyDraft | undefined;
  threadingEnabled: boolean;
  signalBridgedRoom: boolean;
  /** Sent from a fork draft: its messages without a relation start the fork or join it. */
  forkStart?: ForkStart;
};

export type StartRoomInputSendSessionOptions = {
  pending?: PendingUploadSend;
  textContent?: IContent;
  midTurnMode?: MidTurnMode;
  /** True when `midTurnMode` was explicitly picked from the Send menu rather than defaulted. */
  explicitMidTurnMode?: boolean;
  rootModel?: ThreadModelContent | null;
  batch?: {
    fileItems: TUploadItem[];
    uploads?: Upload[];
    /** False admits only this batch, without retrying an earlier session’s failed files. */
    retryExistingFailures?: boolean;
  };
  context?: RoomInputSendContext;
  completeWithinCall?: boolean;
  composerFallback?: Descendant[];
  recovery?: SendDraftSnapshot['recovery'];
  composerContext?: ComposerContext;
  composerAlreadyReset?: boolean;
  onUploadSent?: (file: TUploadContent, rootEventId?: string) => void;
  /** False keeps this event from going out and gives the composer back any unsent content. */
  beforeSend?: (room: Room, threadId?: string) => boolean;
  /**
   * Hears of the local echo of this send's text message, in the room it goes to, as it is made:
   * also after the composer has gone, or shows another room.
   */
  onLocalEchoCreated?: (eventId: string, room: Room) => void;
  /**
   * Invoked once when this send's text is handed off to Matrix (local echo / send completed) OR
   * restored via `composerFallback` (passed as the argument), OR when `textContent` is undefined
   * and the send finishes. On disposal, an unsent queued text passes its draft back to its owner.
   */
  onTextConsumed?: (draft?: Descendant[], stop?: 'dispose') => void;
};

export type RoomInputReplyDraftContext = Pick<RoomInputSendContext, 'roomId' | 'replyDraft'>;

type UseRoomInputSendSessionControllerOptions = {
  mx: MatrixClient;
  room: Room;
  roomId: string;
  threadId?: string;
  replyDraft?: IReplyDraft;
  threadingEnabled?: boolean;
  clearReplyDraft: (context: RoomInputReplyDraftContext) => void;
  editor: Editor;
  sendTypingStatus: (typing: boolean) => void;
  attachments: RoomInputAttachmentAccess;
  mountedRef?: MutableRefObject<boolean>;
  passive?: boolean;
  buildUploadMessageContent: (
    fileItem: TUploadItem,
    mxc: string,
    signalBridgedRoom: boolean
  ) => Promise<IContent>;
  restoreComposerFallbackForRoom?: (
    roomId: string,
    fragment: Descendant[],
    threadId?: string
  ) => void;
  onRoomMessageSent?: (eventId: string) => boolean | void;
  /** A fork draft's composer (`RoomInput`): its sends start the fork. */
  forkFrom?: ThreadForkRef;
  takeRootModelDraft?: (room: Room) => ThreadModelContent | undefined;
  /** Key for parking/adopting sends of a staged-draft composer apart from target rooms. */
  stagedDraftKey?: string;
};

export const hasFailedPasteMarkerInText = (
  textContent: IContent | undefined,
  fileItems: TUploadItem[]
): boolean =>
  hasPasteMarkerInText(
    textContent,
    fileItems.filter((fileItem) => Boolean(fileItem.prepError))
  );

const readMidTurnMode = (content?: IContent): MidTurnMode | undefined => {
  const mode = content?.[MID_TURN_MODE_KEY];
  return isMidTurnMode(mode) ? mode : undefined;
};

const createSendSession = (
  context: RoomInputSendContext,
  files: TUploadContent[],
  fields: Pick<
    SendSession,
    | 'textContent'
    | 'midTurnMode'
    | 'rootModel'
    | 'composerFallback'
    | 'composerContext'
    | 'failFast'
    | 'pending'
    | 'uploads'
    | 'onUploadSent'
    | 'beforeSend'
    | 'onLocalEchoCreated'
    | 'onTextConsumed'
    | 'composer'
  >
): SendSession => ({
  ...fields,
  room: context.room,
  roomId: context.roomId,
  threadId: context.threadId,
  replyDraft: context.replyDraft,
  threadingEnabled: context.threadingEnabled,
  signalBridgedRoom: context.signalBridgedRoom,
  forkStart: context.forkStart,
  replyCleared: false,
  ...createRoomInputSendSessionState({
    files,
    hasText: Boolean(fields.textContent),
    threadId: context.threadId,
    replyDraft: context.replyDraft,
    threadingEnabled: context.threadingEnabled,
  }),
});

/**
 * A fork draft's start, which every send of the draft shares: one message carries the reference
 * (`root`, its ID once the server has it) and all later ones join its thread.
 */
type ForkStart = { ref: ThreadForkRef; root?: Promise<string | undefined> };

/**
 * A fork draft's send to its room's top level belongs to the fork: see `placeMessage`.
 */
const withForkStart = (
  context: RoomInputSendContext,
  roomId: string,
  forkStart: ForkStart | undefined
): RoomInputSendContext =>
  forkStart && !context.forkStart && context.roomId === roomId && !context.threadId
    ? { ...context, forkStart }
    : context;

/**
 * Where a fork draft's message without a relation goes: into the thread of the message that started
 * the fork, once the server confirmed it, or, as the first, it starts the fork, and `settle` hears its
 * server ID; one that was not sent (no ID) gives way to the next.
 */
const placeInFork = async (
  fork: ForkStart
): Promise<{ rootId: string } | { settle: (rootId?: string) => void }> => {
  const started = fork.root;
  if (started) {
    const rootId = await started;
    return rootId ? { rootId } : placeInFork(fork);
  }
  let resolve!: (rootId?: string) => void;
  const root = new Promise<string | undefined>((done) => {
    resolve = done;
  });
  fork.root = root;
  return {
    settle: (rootId) => {
      if (!rootId && fork.root === root) fork.root = undefined;
      resolve(rootId);
    },
  };
};

export const skipsRootModel = (content?: IContent): boolean =>
  (content !== undefined && content.msgtype !== 'm.text') ||
  (typeof content?.body === 'string' && /^[!/]/.test(content.body.trim()));

/**
 * A session's message with the relation it gets. In a fork draft exactly one message carries the
 * reference: the first without a relation, whose `settleFork` hears its server ID. Each later one,
 * a queued text, a caption or an upload sent again, joins that message's thread.
 */
const placeMessage = async (
  session: SendSession,
  rawContent: IContent
): Promise<{
  content: IContent;
  relation: ReturnType<typeof getMessageRelation>;
  settleFork?: (rootId?: string) => void;
}> => {
  const content = session.midTurnMode
    ? { ...rawContent, [MID_TURN_MODE_KEY]: session.midTurnMode }
    : rawContent;
  const relation = getSendSessionRelation(session);
  if (relation) return { content: { ...content, 'm.relates_to': relation }, relation };
  const fork = session.forkStart;
  if (!fork) {
    const pick = !content['m.relates_to'] ? session.rootModel : undefined;
    return { content: pick ? { ...content, ...pick } : content, relation: undefined };
  }
  const place = await placeInFork(fork);
  if ('rootId' in place) {
    const joined = getMessageRelation(undefined, undefined, place.rootId);
    return { content: { ...content, 'm.relates_to': joined }, relation: joined };
  }
  return {
    content: { ...content, ...threadForkContent(fork.ref, session.roomId) },
    relation: undefined,
    settleFork: place.settle,
  };
};

const clearReplyDraftForSession = (session: SendSession) => {
  if (session.replyCleared) return;

  session.replyCleared = true;
  session.composer.clearReplyDraft({
    roomId: session.roomId,
    replyDraft: session.replyDraft,
  });
};

const consumeSessionText = (session: SendSession, restoredDraft?: Descendant[]) => {
  takeSendDraftSnapshot(session.composerFallback);
  const callback = session.onTextConsumed;
  session.onTextConsumed = undefined;
  callback?.(restoredDraft);
};

/** Updates the captured draft, not the outgoing caption that references the accepted file. */
export const forgetDeliveredPaste = (nodes: Descendant[] = [], fileName: string): void => {
  nodes.forEach((node, index) => {
    if (!('children' in node)) return;
    if (node.type === BlockType.PasteMarker && node.fileName === fileName)
      nodes.splice(index, 1, { text: '' });
    else forgetDeliveredPaste(node.children, fileName);
  });
};

const enrolledRemainder = ({ composer, roomId, orderedFiles, sentFiles }: SendSession) =>
  uploadDraftItems(
    composer.attachments,
    roomId,
    orderedFiles.filter((file) => !sentFiles.has(file)),
    true
  );

const restoreCapturedText = (
  composer: SessionComposer,
  context: ComposerContext,
  draft?: SendDraftSnapshot,
  items: TUploadItem[] = []
) => {
  const fragment = takeSendDraftSnapshot(draft);
  if (!fragment) return undefined;
  if (draft?.recovery) draft.recovery(fragment, items, composer.attachments);
  else composer.restoreText(context, fragment);
  return fragment;
};

const restoreComposerFallback = (session: SendSession) => {
  session.textPending = false;
  const fragment = restoreCapturedText(
    session.composer,
    session.composerContext,
    session.composerFallback,
    session.composerFallback?.recovery && enrolledRemainder(session)
  );
  consumeSessionText(session, fragment);
};

const disposeCapturedText = (
  draft: SendDraftSnapshot | undefined,
  context: ComposerContext,
  restoreRetainedText: SessionComposer['restoreRetainedText'],
  onTextConsumed: StartRoomInputSendSessionOptions['onTextConsumed'],
  items: TUploadItem[] = []
) => {
  const fragment = takeSendDraftSnapshot(draft);
  if (draft?.recovery) {
    draft.recovery(fragment, items);
    onTextConsumed?.(undefined, 'dispose');
  } else if (onTextConsumed) onTextConsumed(fragment, 'dispose');
  else if (fragment) restoreRetainedText(context, fragment);
};

const disposeSessionText = (session: SendSession) =>
  disposeCapturedText(
    session.composerFallback,
    session.composerContext,
    session.composer.restoreRetainedText,
    session.onTextConsumed,
    session.composerFallback?.recovery && enrolledRemainder(session)
  );

const confirmedUploadRoot = (session: SendSession) =>
  session.pending?.fromCompact &&
  session.opensUploadThread &&
  !session.replyDraft &&
  !session.forkStart &&
  isConfirmedMatrixEventId(session.rootEventId)
    ? session.rootEventId
    : undefined;

const settlePendingUpload = (
  store: ReturnType<typeof useStore>,
  mx: MatrixClient,
  session: SendSession,
  stop: PendingUploadStop
): boolean => {
  const { pending, roomId, composer } = session;
  if (!pending) return false;
  const root = confirmedUploadRoot(session);
  const recovery = session.composerFallback?.recovery;
  const live = stop === 'restore';
  if (!root && !recovery && !live) return false;
  const destination = root ?? (live ? session.rootEventId : undefined);
  const board = composer.attachments.board;
  const offscreenSdk =
    composer.sdkThread &&
    (!composer.showsContext(session.composerContext) || (board && isDetachedComposerBoard(board)));
  if (!recovery && !destination && !offscreenSdk) {
    restoreComposerFallback(session);
    return true;
  }
  const items = enrolledRemainder(session);
  const caption = takeSendDraftSnapshot(session.composerFallback);
  const key = getRoomInputDraftKey(
    mx.getUserId() ?? '',
    roomId,
    destination ?? session.composerContext.threadId
  );
  const mayRecover = pending.mayRecover ?? composer.accountActive;
  if (recovery || root || items.length) {
    (recovery ?? createUploadDraftRecovery(store, mx, key, roomId, mayRecover))(
      caption,
      items,
      live ? composer.attachments : undefined
    );
  } else if (caption && mayRecover()) {
    restoreTextToDraft(store, key, caption);
  }
  consumeSessionText(session);
  return true;
};

const canSendSession = (session: SendSession) =>
  session.composer.accountActive() && session.pending?.active() !== false;

const getSessionUploads = (session: SendSession): [Upload[], TUploadContent[]] => {
  const snapshot = session.composer.attachments.snapshot(session.roomId);
  return [session.uploads ?? snapshot.uploads, [...trackedAttachments(snapshot).keys()]];
};

const pendingBatchStatus = (session: SendSession) => {
  const snapshot = session.composer.attachments.snapshot(session.roomId);
  const items = trackedAttachments(snapshot);
  const status = session.orderedFiles.map((file) => {
    const item = items.get(file);
    if (
      !item ||
      item.prepError ||
      item.compression?.status === 'zipFailed' ||
      needsUploadEncryption(session.room, item)
    )
      return UploadStatus.Error;
    return item.compression?.status === 'compressing'
      ? UploadStatus.Idle
      : snapshot.uploads.find((upload) => upload.file === file)?.status;
  });
  if (status.includes(UploadStatus.Error)) return 'failed';
  return status.every((entry) => entry === UploadStatus.Success) ? 'ready' : 'wait';
};

const isReleasableTooLargeItem = (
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
const releaseTooLargeUploads = (session: SendSession): void => {
  const snapshot = session.composer.attachments.snapshot(session.roomId);
  const itemsByFile = trackedAttachments(snapshot);
  const uploadMap = new Map(
    (session.uploads ?? snapshot.uploads).map((upload) => [upload.file, upload])
  );
  const droppedFiles = session.orderedFiles.filter(
    (file) =>
      !session.sentFiles.has(file) &&
      isReleasableTooLargeItem(itemsByFile.get(file), uploadMap.get(file))
  );
  if (droppedFiles.length === 0) return;
  const dropped = new Set(droppedFiles);
  session.orderedFiles = session.orderedFiles.filter((file) => !dropped.has(file));
  droppedFiles.forEach((file) => session.failedFiles.delete(file));
  session.composer.attachments.clearEnrollment(droppedFiles);
};

const isSessionStalled = (session: SendSession) =>
  isRoomInputSendSessionStalled(session, ...getSessionUploads(session));

/**
 * The content with the submission marker of the event the session sends now (`sending` as in
 * `getSubmissionMarker`), taken from the session's state at that moment.
 */
const withSubmissionMarker = <T extends IContent>(
  session: SendSession,
  content: T,
  sending: TUploadContent | undefined
): T => {
  const marker = getSubmissionMarker(session, ...getSessionUploads(session), sending);
  return marker ? { ...content, [SUBMISSION_CONTENT_KEY]: marker } : content;
};

// Queued texts go out in order. A cancelled or refused entry leaves the slot free, and texts
// beside a stalled upload never have to wait for it to be retried.
const releaseQueuedSends = (sendSlot: SendSlot) => {
  const session = sendSlot.session;
  if (!session) {
    while (!sendSlot.session && !sendSlot.processing && sendSlot.queued.length > 0) {
      sendSlot.queued.shift()?.();
    }
  } else if (isSessionStalled(session)) {
    sendSlot.queued.splice(0).forEach((startQueued) => startQueued());
  }
};

const clearSendSession = (
  mx: MatrixClient,
  store: ReturnType<typeof useStore>,
  sendSlot: SendSlot,
  stop?: PendingUploadStop
) => {
  const session = sendSlot.session;
  const sends = sendsByClient.get(mx);
  sendSlot.session = undefined;
  sendSlot.offerKey = undefined;
  sends?.slots.delete(sendSlot);
  sendSlot.stopWatching?.();
  sendSlot.stopWatching = undefined;
  sendSlot.adopted = false;
  if (session) {
    if (stop) {
      if (!settlePendingUpload(store, mx, session, stop)) disposeSessionText(session);
    } else if (!session.textPending) consumeSessionText(session);
    session.composer.attachments.clearEnrollment(session.orderedFiles);
  }
  if (stop === 'dispose') sendSlot.queued.splice(0).forEach((settle) => settle(stop));
  session?.pending?.finish(stop);
  sends?.listeners.forEach((listener) => listener(sendSlot));
};

/** Ends only idle waits on files the draft is about to destroy. The other sends settle themselves. */
export const disposeDraftUploadSends = (
  mx: MatrixClient,
  store: ReturnType<typeof useStore>,
  items: TUploadItem[]
): void => {
  if (!items.length) return;
  const files = new Set(items.map(({ file }) => file));
  sendsByClient.get(mx)?.slots.forEach((slot) => {
    const { session } = slot;
    if (
      session &&
      !session.pending &&
      !session.failFast &&
      !slot.processing &&
      session.orderedFiles.some((file) => files.has(file) && !session.sentFiles.has(file))
    ) {
      clearSendSession(mx, store, slot, 'dispose');
    }
  });
};

export const useRoomInputSendSessionController = ({
  mx,
  room,
  roomId,
  threadId,
  replyDraft,
  threadingEnabled = true,
  clearReplyDraft,
  editor,
  sendTypingStatus,
  attachments,
  mountedRef,
  passive = false,
  buildUploadMessageContent,
  restoreComposerFallbackForRoom,
  onRoomMessageSent,
  forkFrom,
  takeRootModelDraft,
  stagedDraftKey,
}: UseRoomInputSendSessionControllerOptions): {
  hasActiveSendSession: (file?: TUploadContent) => boolean;
  /** A send this composer took over from one that unmounted is still going out. */
  joinedSendPending: boolean;
  processSendSession: () => Promise<void>;
  startSendSession: (options?: StartRoomInputSendSessionOptions) => Promise<void>;
  /** Puts text that was not sent back: into the editor while it shows `context`, else its draft. */
  restoreText: (context: ComposerContext, fragment: Descendant[]) => void;
} => {
  const store = useStore();
  const sends = sendsOf(mx);
  const threadView = useInConversationView();
  const draftView = useAppThreadDraftView();
  const draftViewRef = useLatestRef(draftView);
  // Fast Refresh keeps the mounted holder, but an app thread step needs a holder of its own.
  const [slotRef, setSlotRef] = useState(() => ({ current: createSendSlot(), view: draftView }));
  const draftChanged = slotRef.view !== draftView;
  if (draftChanged) setSlotRef({ current: createSendSlot(), view: draftView });
  const [, refreshSlot] = useReducer((version: number) => version + 1, 0);
  const slot = slotRef.current;
  // A fork draft keeps its text, and its sends' text to put back, apart from its thread's. Its sends
  // share one start (ThreadView keeps the draft's reference as one object while it shows).
  const composerThreadId = forkFrom ? threadForkDraftId(forkFrom) : threadId;
  const forkStart = useMemo<ForkStart | undefined>(
    () => (forkFrom ? { ref: forkFrom } : undefined),
    [forkFrom]
  );
  const composerKey =
    stagedDraftKey ?? voiceComposerKey({ roomId, threadId: composerThreadId, threadView });
  // The held send can outlive an empty app draft handle. Only the app may take it back.
  const draftParkKey = draftView === undefined ? undefined : `app-thread-draft:${composerKey}`;
  const composerKeyRef = useLatestRef(composerKey);
  const clientRef = useLatestRef(mx);
  const composerContextRef = useRef({ roomId, threadId: composerThreadId });
  composerContextRef.current = { roomId, threadId: composerThreadId };
  const onRoomMessageSentRef = useLatestRef(onRoomMessageSent);
  const { accountActive, ownerSessionId } = useMemo(() => {
    const sameAccount = captureAccountGuard(store);
    return {
      accountActive: () => sameAccount() && !isClientDeactivated(mx),
      ownerSessionId: getActiveSession()?.sessionId,
    };
  }, [mx, store]);

  const showsContext = useCallback(
    (context?: ComposerContext) =>
      accountActive() &&
      (mountedRef?.current ?? true) &&
      clientRef.current === mx &&
      draftViewRef.current === slotRef.view &&
      (!context || sameComposerContext(composerContextRef.current, context)),
    [accountActive, clientRef, draftViewRef, mountedRef, mx, slotRef]
  );
  const restoreRetainedText = useCallback(
    (context: ComposerContext, fragment: Descendant[]) => {
      if (
        !ownerSessionId ||
        isEmptyEditor({ children: fragment }) ||
        !isDraftSessionRetained(ownerSessionId)
      )
        return;
      const key =
        stagedDraftKey ??
        getRoomInputDraftKey(mx.getUserId() ?? '', context.roomId, context.threadId);
      restoreTextToDraft(store, key, fragment);
    },
    [mx, ownerSessionId, stagedDraftKey, store]
  );
  const restoreText = useCallback(
    (context: ComposerContext, fragment: Descendant[]) => {
      if (!accountActive()) restoreRetainedText(context, fragment);
      else if (showsContext(context)) restoreEditorContent(editor, fragment);
      else restoreComposerFallbackForRoom?.(context.roomId, fragment, context.threadId);
    },
    [accountActive, editor, restoreComposerFallbackForRoom, restoreRetainedText, showsContext]
  );
  // A composer that went, or shows another room or thread, does not open the sent thread.
  const reportSent = useCallback(
    (context: ComposerContext, eventId: string) =>
      showsContext(context) && onRoomMessageSentRef.current?.(eventId) === true,
    [onRoomMessageSentRef, showsContext]
  );

  const sendSessionText = useCallback(
    async (session: SendSession, sendSlot?: SendSlot) => {
      if (!session.textContent) return;
      if (!canSendSession(session)) throw new BeforeSendRefusedError();

      const processing = sendSlot?.processing;
      const { content, relation, settleFork } = await placeMessage(session, session.textContent);
      const markedContent = withSubmissionMarker(session, content, undefined);
      // Content too large for one event goes as a long-text sidecar, as MindRoom's long replies do.
      // A failed upload throws before anything is sent, so the text returns to the composer.
      let eventContent: IContent;
      try {
        if (!canSendSession(session)) throw new BeforeSendRefusedError();
        eventContent =
          contentBytes(markedContent) <= MAX_EVENT_CONTENT_BYTES
            ? markedContent
            : await uploadLongTextSidecar(
                mx,
                session.room,
                markedContent,
                buildLongTextPreview(markedContent)
              );
        if (
          !canSendSession(session) ||
          session.beforeSend?.(session.room, getReplyThreadRootId(relation)) === false
        )
          throw new BeforeSendRefusedError();
      } catch (error) {
        settleFork?.();
        throw error;
      }
      if (!relation) session.rootModel = undefined;
      const txnId = mx.makeTxnId();
      if (sendSlot && sendSlot.session !== session) return settleFork?.();
      if (!canSendSession(session)) {
        settleFork?.();
        throw new BeforeSendRefusedError();
      }
      if (processing) processing.phase = 'sending';
      const sendPromise = mx.sendMessage(session.roomId, eventContent as never, txnId);
      const localEvent = session.room.getEventForTxnId(txnId);
      const localEventId = localEvent?.getId();
      let roomMessageSentNotified = false;

      const notifyRoomMessageSent = (eventId: string | undefined) => {
        if (!eventId || roomMessageSentNotified || session.pending) return;

        const sentEventIdToNotify = sentRoomEventId(session, eventId, relation);
        if (!sentEventIdToNotify) return;

        roomMessageSentNotified = true;
        reportSentFromSession(session, sentEventIdToNotify);
      };

      if (localEventId === `~${session.roomId}:${txnId}`) {
        if (!relation && session.sentFiles.size === 0) {
          session.onLocalEchoCreated?.(localEventId, session.room);
        }
        notifyRoomMessageSent(localEventId);
      }

      const sent = sendPromise.then(
        ({ event_id }) => {
          settleFork?.(event_id);
          notifyRoomMessageSent(event_id);
        },
        (error: unknown) => {
          settleFork?.();
          throw error;
        }
      );
      if (localEvent) {
        // The message has its own row from here on: pending, then sent, or "Not sent" with Retry
        // and Delete. So the session does not wait for the server, and the client's queue sends
        // the next message after this one.
        sent.catch(() => undefined);
      } else {
        await sent;
      }
      if (processing) processing.phase = 'working';

      if (sendSlot && sendSlot.session !== session) return;
      session.textPending = false;
      consumeSessionText(session);
      if (canSendSession(session)) clearReplyDraftForSession(session);
    },
    [mx]
  );

  const sendSessionUpload = useCallback(
    async (
      sendSlot: SendSlot,
      session: SendSession,
      file: TUploadContent,
      mxc: string,
      isRoot: boolean
    ) => {
      const processing = sendSlot.processing;
      const { attachments, buildUploadMessageContent } = session.composer;
      const fileItem = trackedAttachments(attachments.snapshot(session.roomId)).get(file);
      if (!fileItem) throw new Error('Missing upload item for send session.');
      // Media builders may upload a thumbnail using the same encryption as the file.
      if (needsUploadEncryption(session.room, fileItem)) throw new BeforeSendRefusedError();

      const rawContent = await buildUploadMessageContent(fileItem, mxc, session.signalBridgedRoom);
      if (sendSlot.session !== session) return;
      if (!canSendSession(session)) throw new BeforeSendRefusedError();
      const { content, relation, settleFork } = await placeMessage(session, rawContent);
      // An upload retried while this file built or waited for its fork holds it back, as
      // resolveRoomInputSendStep does: the file stays unsent, gives up its place as the fork's
      // start, and the session builds and places it again once nothing uploads.
      const [liveUploads, liveFiles] = getSessionUploads(session);
      if (
        sendSlot.session !== session ||
        !liveFiles.includes(file) ||
        isRoomInputSendSessionUploading(session, liveUploads, liveFiles)
      ) {
        settleFork?.();
        return;
      }
      if (
        !canSendSession(session) ||
        needsUploadEncryption(session.room, fileItem) ||
        session.beforeSend?.(session.room, getReplyThreadRootId(relation)) === false
      ) {
        settleFork?.();
        throw new BeforeSendRefusedError();
      }
      const txnId = mx.makeTxnId();
      const eventContent = withSubmissionMarker(session, content, file);
      const { pending } = session;
      if (
        pending &&
        ((pending.cancellable && pendingBatchStatus(session) !== 'ready') || !pending.admit())
      ) {
        settleFork?.();
        return;
      }
      if (sendSlot.session !== session || !canSendSession(session)) {
        settleFork?.();
        throw new BeforeSendRefusedError();
      }
      if (processing) processing.phase = 'sending';
      const response = await mx
        .sendMessage(session.roomId, eventContent as never, txnId)
        .catch((error: unknown) => {
          settleFork?.();
          // The composer keeps the attachment to send again; drop the unsent echo.
          discardFailedLocalEcho(mx, session.room.getEventForTxnId(txnId));
          throw error;
        });
      if (processing) processing.phase = 'working';
      if (!relation) session.rootModel = undefined;
      settleFork?.(response.event_id);
      if (sendSlot.session !== session) return;
      const sentEventIdToNotify = sentRoomEventId(session, response.event_id, relation);

      session.sentFiles.add(file);
      const paste = fileItem.metadata.mindroomPasteAttachment;
      if (paste) forgetDeliveredPaste(session.composerFallback?.fragment, paste.fileName);
      session.failedFiles.delete(file);
      if (isRoot) {
        // A root that joined a fork another message started keeps that thread for the rest.
        session.rootEventId =
          relation?.rel_type === RelationType.Thread && relation.event_id
            ? relation.event_id
            : response.event_id;
      }
      session.onUploadSent?.(file, session.rootEventId);
      if (!canSendSession(session)) return;
      clearReplyDraftForSession(session);
      // The composer that took the send over meanwhile holds the file now.
      session.composer.attachments.remove(session.roomId, [file]);
      if (pending?.promote) {
        const root = isRoot ? session.rootEventId : sentEventIdToNotify;
        if (root) {
          session.openedThreadId = root;
          if (!pending.promote(root)) session.openedThreadId = undefined;
        }
      } else if (sentEventIdToNotify) {
        if (pending && session.failFast && !session.threadingEnabled)
          session.deferredRoomEventId ??= sentEventIdToNotify;
        else reportSentFromSession(session, sentEventIdToNotify);
      }
    },
    [mx]
  );

  const processSendSession = useCallback(
    async (sendSlot: SendSlot = slotRef.current) => {
      if (sendSlot.processing) return;

      const processing: NonNullable<SendSlot['processing']> = { phase: 'working' };
      sendSlot.processing = processing;
      try {
        while (sendSlot.processing === processing && sendSlot.session) {
          const session = sendSlot.session;
          // Already-issued requests update delivery above. Never admit another event after exit.
          if (!canSendSession(session)) {
            if (
              session.failFast &&
              !session.pending &&
              (session.textPending ||
                session.orderedFiles.some((file) => !session.sentFiles.has(file)))
            )
              throw new BeforeSendRefusedError();
            clearSendSession(mx, store, sendSlot, 'dispose');
            return;
          }
          if (session.pending?.cancellable) {
            const admission = pendingBatchStatus(session);
            if (admission === 'wait') return;
            if (admission === 'failed') {
              session.pending.finish('restore');
              return;
            }
          }
          if (!session.failFast) releaseTooLargeUploads(session);

          const step = resolveRoomInputSendStep(session, ...getSessionUploads(session));

          if (step.kind === 'wait') {
            // Once its composer went, no one can retry or remove the files it waits for.
            if (!session.composer.showsContext() && isSessionStalled(session))
              clearSendSession(mx, store, sendSlot);
            return;
          }
          if (step.kind === 'complete') {
            if (session.deferredRoomEventId)
              reportSentFromSession(session, session.deferredRoomEventId);
            clearSendSession(mx, store, sendSlot);
            return;
          }

          try {
            if (step.kind === 'send-text') {
              await sendSessionText(session, sendSlot);
              continue;
            }
            await sendSessionUpload(sendSlot, session, step.file, step.mxc, step.isRoot);
          } catch (error) {
            if (sendSlot.session !== session) return;
            if (!canSendSession(session)) {
              if (session.failFast && !session.pending) throw error;
              continue;
            }
            if (step.kind === 'send-text') {
              if (
                session.pending &&
                (confirmedUploadRoot(session) || session.composerFallback?.recovery)
              ) {
                session.pending.finish('restore');
                return;
              }
              if (session.failFast && session.pending) throw error;
              // Only a text that never got a row of its own fails here.
              restoreComposerFallback(session);
              if (session.failFast) throw error;
              continue;
            }
            const { pending } = session;
            if (pending) {
              if (!(error instanceof BeforeSendRefusedError))
                session.composer.attachments.deliveryError?.(session.roomId, step.file, error);
              if (
                session.sentFiles.size === 0 ||
                session.composerFallback?.recovery ||
                session.rootEventId ||
                (session.threadId && !session.composer.showsContext(session.composerContext))
              ) {
                pending.finish('restore');
                return;
              }
              if (!session.failFast) {
                session.pending = undefined;
                pending.finish();
              }
            }
            if (session.failFast) throw error;
            if (session.composerFallback?.recovery || error instanceof BeforeSendRefusedError) {
              if (session.textPending) restoreComposerFallback(session);
              clearSendSession(mx, store, sendSlot);
              return;
            }
            if (step.isRoot) {
              // The caption goes on without it (resolveRoomInputSendStep).
              session.blockedRoot = true;
              continue;
            }
            session.failedFiles.add(step.file);
          }
          if (sendSlot.session !== session) return;
        }
      } finally {
        if (sendSlot.processing === processing) {
          sendSlot.processing = undefined;
          if (!sendSlot.session || canSendSession(sendSlot.session)) releaseQueuedSends(sendSlot);
        }
      }
    },
    [mx, sendSessionText, sendSessionUpload, slotRef, store]
  );

  const parkSlot = useCallback(
    (target: SendSlot, notifyAlways: boolean) => {
      target.detached = true;
      target.offerKey = undefined;
      const { session } = target;
      if (!session) return;
      // A room send can follow the thread it opened, or return to its originating composer.
      const key =
        (session.openedThreadId
          ? openedThreadParkKey(
              session.room,
              session.roomId,
              session.openedThreadId,
              store.get(threadViewVoiceComposersAtom).map((entry) => entry.key)
            )
          : undefined) ??
        session.originParkKey ??
        composerKeyRef.current;
      // Only the first offer is visible. A collision doesn't queue a later offer for this send.
      if (offeredSlot(sends, key)) return;
      target.offerKey = key;
      if (notifyAlways || key !== composerKeyRef.current) {
        sends.listeners.forEach((listener) => listener());
      }
    },
    [composerKeyRef, sends, store]
  );

  const startSendSession = useCallback(
    async (
      {
        textContent,
        midTurnMode,
        explicitMidTurnMode = false,
        rootModel,
        pending,
        batch,
        context,
        completeWithinCall = false,
        composerFallback,
        recovery,
        composerContext,
        composerAlreadyReset = false,
        onUploadSent,
        beforeSend,
        onLocalEchoCreated,
        onTextConsumed,
      }: StartRoomInputSendSessionOptions = {},
      sendSlot: SendSlot = slotRef.current,
      queuedParkKey?: string,
      startAtOrigin?: () => Promise<void>
    ) => {
      if (pending && !pending.active()) return;
      // A queued send settles on its original draft, which a matching remount can now own.
      if (startAtOrigin && queuedParkKey !== (stagedDraftKey ?? draftParkKey ?? composerKey))
        return startAtOrigin();
      // The session takes what it needs of this composer now: it may outlive it.
      const composer: SessionComposer = {
        accountActive,
        sdkThread: threadView && draftView === undefined && !stagedDraftKey,
        attachments,
        buildUploadMessageContent,
        clearReplyDraft,
        restoreText,
        restoreRetainedText,
        reportSent,
        showsContext,
      };
      const acquireRootModel = (target: RoomInputSendContext, hasFiles = false) => {
        if (rootModel !== undefined) return rootModel ?? undefined;
        if (
          target.roomId !== roomId ||
          target.threadingEnabled === false ||
          target.threadId ||
          target.replyDraft ||
          target.forkStart ||
          skipsRootModel(textContent) ||
          (!hasFiles && textContent?.['m.relates_to'])
        )
          return undefined;
        return takeRootModelDraft?.(target.room);
      };
      const resolvedMidTurnMode =
        (isMidTurnMode(midTurnMode) ? midTurnMode : undefined) ?? readMidTurnMode(textContent);
      const targetComposerContext = composerContext ?? { roomId, threadId: composerThreadId };
      const originParkKey =
        queuedParkKey ??
        stagedDraftKey ??
        (sameComposerContext(targetComposerContext, { roomId, threadId: composerThreadId })
          ? (draftParkKey ?? composerKey)
          : voiceComposerKey({ ...targetComposerContext, threadView }));
      let activeSlot = sendSlot;
      if (
        activeSlot === slotRef.current &&
        ((composerContext &&
          (!sameComposerContext(composerContext, composerContextRef.current) ||
            (activeSlot.session &&
              !sameComposerContext(activeSlot.session.composerContext, composerContext)))) ||
          (activeSlot.session &&
            isSessionStalled(activeSlot.session) &&
            (batch?.fileItems.length ?? 0) > 0))
      ) {
        activeSlot = createSendSlot(true);
      }
      const captureDraft = (): SendDraftSnapshot =>
        pending?.captionDraft ?? {
          recovery,
          fragment: textContent
            ? (composerFallback ?? structuredClone(editor.children))
            : undefined,
        };
      const restoreResetFallback = () => {
        if (!composerAlreadyReset || !composerFallback) return;
        const fragment = restoreCapturedText(
          composer,
          targetComposerContext,
          {
            fragment: composerFallback,
            recovery,
          },
          recovery &&
            uploadDraftItems(
              attachments,
              targetComposerContext.roomId,
              batch?.fileItems.map(({ file }) => file) ?? []
            )
        );
        onTextConsumed?.(fragment);
      };
      const resetComposer = () => {
        if (composerAlreadyReset) return;
        resetEditor(editor);
        resetEditorHistory(editor);
        sendTypingStatus(false);
      };
      const contextWithReply = (reply: IReplyDraft | undefined) =>
        withForkStart(
          context ?? {
            roomId,
            room,
            threadId,
            replyDraft: reply,
            threadingEnabled,
            signalBridgedRoom: isSignalBridgeRoom(room),
          },
          roomId,
          forkStart
        );
      const existingSession = activeSlot.session;
      if (existingSession) {
        if (completeWithinCall) {
          if (pending) return pending.finish('restore');
          restoreResetFallback();
          throw new Error(LIFECYCLE_COMPLETE_ACTIVE_SESSION_ERROR);
        }
        if (
          batch?.retryExistingFailures !== false &&
          hasRoomInputSendFailures(existingSession) &&
          !composerAlreadyReset
        ) {
          // Send again: the attachments whose send failed go out again; text being sent stays
          // in the composer meanwhile. An explicit menu pick overrides the session's saved mode.
          if (explicitMidTurnMode && resolvedMidTurnMode) {
            existingSession.midTurnMode = resolvedMidTurnMode;
          }
          existingSession.blockedRoot = false;
          existingSession.failedFiles.clear();
          await processSendSession(activeSlot);
          return;
        }
        // Repeated sends while uploads are still resolving should not create duplicate events.
        if (!textContent && !batch?.fileItems.length) {
          onTextConsumed?.();
          return;
        }
        if (
          !pending &&
          hasFailedPasteMarkerInText(textContent, attachments.snapshot(context?.roomId).staged)
        ) {
          restoreResetFallback();
          return;
        }
        // The composer takes the message now, as it does any message; the reply draft the earlier
        // message took stays with that one.
        const nextDraft = captureDraft();
        resetComposer();
        const nextContext = contextWithReply(
          replyDraft === existingSession.replyDraft ? undefined : replyDraft
        );
        const nextRootModel = acquireRootModel(nextContext, Boolean(batch?.fileItems.length));
        if (!pending && isSessionStalled(existingSession)) {
          // The session waits for the person to retry an attachment; the text does not wait
          // with it and gets its row at once.
          const session = createSendSession(nextContext, [], {
            textContent,
            midTurnMode: resolvedMidTurnMode,
            rootModel: nextRootModel,
            composerFallback: nextDraft,
            composerContext: targetComposerContext,
            failFast: false,
            beforeSend,
            onLocalEchoCreated,
            onTextConsumed,
            composer,
          });
          const sending = activeSlot.textsBeside.then(() =>
            sendSessionText(session).catch(() => {
              if (canSendSession(session)) restoreComposerFallback(session);
              else
                disposeCapturedText(
                  nextDraft,
                  targetComposerContext,
                  restoreRetainedText,
                  onTextConsumed
                );
            })
          );
          activeSlot.textsBeside = sending;
          await sending;
          return;
        }
        // Otherwise it follows the message still going out, in order.
        const capturedItems = batch?.fileItems ?? [];
        const originAtQueue =
          !pending && capturedItems.length > 0
            ? attachments.snapshot(nextContext.roomId)
            : undefined;
        const trackedAtQueue = originAtQueue && trackedAttachments(originAtQueue);
        const withdrawable = new Set(
          capturedItems.filter(({ file }) => trackedAtQueue?.has(file)).map(({ file }) => file)
        );
        const preEnrolled = originAtQueue?.enrolled.filter(({ file }) => withdrawable.has(file));
        const releasePreEnrollment = () => {
          if (!preEnrolled?.length) return;
          const held = new Set(
            [...sends.slots].flatMap((slot) => slot.session?.orderedFiles ?? [])
          );
          const files = preEnrolled.map(({ file }) => file).filter((file) => !held.has(file));
          if (files.length > 0) attachments.clearEnrollment(files);
        };
        activeSlot.queued.push((stop) => {
          if (pending?.active() === false) return;
          const start = activeSlot.start;
          if (stop || !accountActive() || !start) {
            pending?.finish('dispose');
            if (!pending?.captionDraft) {
              disposeCapturedText(
                nextDraft,
                targetComposerContext,
                restoreRetainedText,
                onTextConsumed,
                recovery && uploadDraftItems(attachments, nextContext.roomId, withdrawable)
              );
            }
            releasePreEnrollment();
            return;
          }
          let queuedItems = capturedItems;
          if (withdrawable.size > 0) {
            // Read the originating board even when an adopter now starts this slot's sends.
            const tracked = trackedAttachments(attachments.snapshot(nextContext.roomId));
            queuedItems = capturedItems.filter(
              ({ file }) => !withdrawable.has(file) || tracked.has(file)
            );
          }
          releasePreEnrollment();
          if (
            queuedItems.length !== capturedItems.length &&
            hasMissingPasteAttachmentForText(textContent, capturedItems, queuedItems)
          ) {
            if (!pending?.captionDraft) {
              const fragment = restoreCapturedText(
                composer,
                targetComposerContext,
                nextDraft,
                recovery &&
                  uploadDraftItems(
                    attachments,
                    nextContext.roomId,
                    queuedItems.map(({ file }) => file)
                  )
              );
              if (fragment) onTextConsumed?.(fragment);
            }
            return;
          }
          const fallback = pending?.captionDraft ? undefined : takeSendDraftSnapshot(nextDraft);
          const options: StartRoomInputSendSessionOptions = {
            textContent,
            midTurnMode: resolvedMidTurnMode,
            explicitMidTurnMode,
            rootModel: nextRootModel ?? null,
            pending,
            // An implicit follow-up is text only. Do not pick up a later board.
            batch: { ...batch, fileItems: queuedItems },
            context: nextContext,
            composerFallback: fallback,
            recovery: nextDraft.recovery,
            composerContext: targetComposerContext,
            composerAlreadyReset: true,
            onUploadSent,
            beforeSend,
            onLocalEchoCreated,
            onTextConsumed,
          };
          void start(options, activeSlot, originParkKey, () =>
            startSendSession(options, createSendSlot(true), originParkKey)
          ).catch((error: unknown) => {
            // eslint-disable-next-line no-console
            console.warn('[room-input] could not send the queued message', error);
          });
        });
        return;
      }

      // An explicit batch is already captured by its sender; an implicit send can only take free files.
      const { staged, uploads } = attachments.snapshot(context?.roomId, !batch);
      const uploadByFile = new Map(
        (batch?.uploads ?? uploads).map((upload) => [upload.file, upload])
      );
      // Even a captured batch cannot send a file an active slot is already delivering.
      const heldFiles = new Set(
        [...sends.slots].flatMap((busy) => busy.session?.orderedFiles ?? [])
      );
      const candidateItems = (batch?.fileItems ?? staged).filter(
        (fileItem) => (pending || isUploadItemReady(fileItem)) && !heldFiles.has(fileItem.file)
      );
      const isDroppedTooLarge = (fileItem: TUploadItem) =>
        !pending &&
        !completeWithinCall &&
        isReleasableTooLargeItem(fileItem, uploadByFile.get(fileItem.file));
      const droppedTooLargeFiles = batch
        ? candidateItems.filter(isDroppedTooLarge).map((item) => item.file)
        : [];
      if (droppedTooLargeFiles.length > 0) {
        attachments.clearEnrollment(droppedTooLargeFiles);
      }
      const sendItems = candidateItems.filter((fileItem) => !isDroppedTooLarge(fileItem));
      const sendFiles = sendItems.map((item) => item.file);
      if (pending && sendFiles.length !== pending.items.length) return pending.finish('restore');
      if (sendFiles.length === 0 && !textContent) {
        onTextConsumed?.();
        return;
      }
      if (!pending && hasFailedPasteMarkerInText(textContent, staged)) {
        restoreResetFallback();
        return;
      }
      attachments.enroll(sendItems);

      const sendContext = contextWithReply(replyDraft);
      const session = createSendSession(sendContext, sendFiles, {
        textContent,
        midTurnMode: resolvedMidTurnMode,
        rootModel: acquireRootModel(sendContext, sendFiles.length > 0),
        composerContext: targetComposerContext,
        failFast: completeWithinCall,
        pending,
        uploads: batch?.uploads,
        onUploadSent,
        beforeSend,
        onLocalEchoCreated,
        onTextConsumed,
        composer,
      });
      session.originParkKey = originParkKey;
      activeSlot.session = session;
      if (pending) {
        pending.abortSession = (stop): true | void => {
          if (activeSlot.session !== session) return;
          if (stop === 'dispose' || !session.composer.accountActive()) {
            // An issued request still determines delivery after the pending row goes away.
            if (!activeSlot.processing) clearSendSession(mx, store, activeSlot, 'dispose');
            return true;
          }
          // An unadmitted preparation no longer owns the slot after cancellation.
          if (pending.cancellable && activeSlot.processing?.phase === 'working') {
            activeSlot.processing = undefined;
          }
          clearSendSession(mx, store, activeSlot, 'restore');
          if (!activeSlot.processing) releaseQueuedSends(activeSlot);
        };
      }
      sends.slots.add(activeSlot);
      // The session wakes on its own uploads, with or without its composer.
      const unsubscribes = sendFiles.map((file) =>
        store.sub(roomUploadAtomFamily(file), () =>
          queueMicrotask(() => void processSendSession(activeSlot))
        )
      );
      activeSlot.stopWatching = () => unsubscribes.forEach((unsubscribe) => unsubscribe());
      if (textContent) {
        // The caption sends last (after the uploads), so free the composer as soon as the
        // session has snapshotted the text instead of when the text event goes out. Keep a
        // clone of the composer content so a caption that never gets a row of its own can be
        // restored (slate mutates editor.children in place).
        session.composerFallback = captureDraft();
        resetComposer();
      }
      // A send queued in a parked slot or started off-context waits under its own key.
      if (activeSlot.detached) parkSlot(activeSlot, true);
      try {
        await processSendSession(activeSlot);
      } catch (error) {
        if (completeWithinCall) {
          if (pending) return pending.finish('restore');
          if (activeSlot.session && !canSendSession(activeSlot.session)) {
            clearSendSession(mx, store, activeSlot, 'dispose');
          } else {
            if (activeSlot.session?.textPending) restoreComposerFallback(activeSlot.session);
            clearSendSession(mx, store, activeSlot);
          }
        }
        throw error;
      }
      if (completeWithinCall && activeSlot.session === session) {
        if (pending) return pending.finish('restore');
        if (session.composerFallback?.recovery && session.textPending)
          restoreComposerFallback(session);
        clearSendSession(mx, store, activeSlot);
        throw new Error(LIFECYCLE_COMPLETE_UNFINISHED_ERROR);
      }
    },
    [
      accountActive,
      threadView,
      roomId,
      threadId,
      composerThreadId,
      forkStart,
      stagedDraftKey,
      takeRootModelDraft,
      draftView,
      draftParkKey,
      composerKey,
      slotRef,
      replyDraft,
      threadingEnabled,
      room,
      editor,
      sendTypingStatus,
      attachments,
      buildUploadMessageContent,
      clearReplyDraft,
      restoreText,
      restoreRetainedText,
      reportSent,
      showsContext,
      mx,
      sends,
      store,
      parkSlot,
      processSendSession,
      sendSessionText,
    ]
  );

  useEffect(() => {
    let disposed = false;
    let queued = false;
    const wake = () => {
      if (queued) return;
      queued = true;
      // Attachment updates can render synchronously inside enrollment/removal. Defer
      // processing until the initiating operation finishes updating the send session.
      queueMicrotask(() => {
        queued = false;
        if (!disposed) void processSendSession(slot);
      });
    };
    const unsubscribe = attachments.subscribe(wake);
    wake();
    return () => {
      disposed = true;
      unsubscribe();
      // A session left waiting for the person ends with its composer (processSendSession).
      queueMicrotask(() => void processSendSession(slot));
    };
  }, [attachments, processSendSession, slot]);

  // React retries a draft change before committing; do not rebind the outgoing starter.
  if (!draftChanged) slot.start = startSendSession;

  // Observe offers synchronously so a replacement can take over before the outgoing composer's
  // cleanup microtask retires a stalled send. The snapshot comes entirely from the live slots.
  const handoff = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        const onChange = (finished?: SendSlot) => {
          if (!finished || finished === slotRef.current) listener();
        };
        sends.listeners.add(onChange);
        return () => sends.listeners.delete(onChange);
      },
      [sends, slotRef]
    ),
    () => {
      if (slot.adopted) return 'adopted';
      if (slot.session || slot.queued.length > 0) return 'busy';
      return offeredSlot(sends, draftParkKey) ?? offeredSlot(sends, composerKey);
    }
  );

  // Even an idle slot may be used by a captured starter after the composer goes.
  useEffect(
    () => () => {
      // Fast Refresh reconnects the same draft before passive cleanup. A departed draft still
      // has its own captured pointer, even when the composer already shows another thread.
      if (!mountedRef || !showsContext()) parkSlot(slotRef.current, false);
    },
    [mountedRef, parkSlot, showsContext, slotRef]
  );

  useEffect(() => {
    const own = slotRef.current;
    if (passive || own.session || own.queued.length > 0) return;
    const parked = offeredSlot(sends, draftParkKey) ?? offeredSlot(sends, composerKey);
    const session = parked?.session;
    if (!parked || !session || session.failFast) return;
    const previous = session.composer.attachments;
    const items = [...trackedAttachments(previous.snapshot(session.roomId)).values()].filter(
      (item) => session.orderedFiles.includes(item.file) && !session.sentFiles.has(item.file)
    );
    const onBoard = new Set(attachments.snapshot(session.roomId).staged.map((item) => item.file));
    const missing = items.filter((item) => !onBoard.has(item.file));
    if (
      draftView !== undefined &&
      missing.length > 0 &&
      store.get(
        composerOfferAtom(
          [mx.getUserId() ?? '', roomId, composerThreadId],
          [],
          resolveCanonicalThreadRootId,
          { pending: session.pending }
        )
      ) !== 'empty'
    )
      return;
    parked.offerKey = undefined;
    parked.detached = false;
    session.composer = {
      ...session.composer,
      attachments,
      sdkThread: threadView && draftView === undefined && !stagedDraftKey,
      restoreText,
      reportSent,
      showsContext,
    };
    // Files from another board (the room's, taken over by a thread's view) leave that one.
    if (previous !== attachments) {
      previous.release(
        session.roomId,
        missing.map((item) => item.file)
      );
      previous.clearEnrollment(items.map((item) => item.file));
    }
    attachments.append(session.roomId, missing);
    attachments.enroll(items);
    parked.adopted = true;
    parked.start = own.start;
    slotRef.current = parked;
    refreshSlot();
  }, [
    attachments,
    composerKey,
    composerThreadId,
    draftParkKey,
    draftView,
    mx,
    passive,
    sends,
    handoff,
    reportSent,
    restoreText,
    roomId,
    showsContext,
    slotRef,
    stagedDraftKey,
    store,
    threadView,
  ]);

  const hasActiveSendSession = useCallback(
    (file?: TUploadContent) => {
      const session = slotRef.current.session;
      return !!session && (file === undefined || session.orderedFiles.includes(file));
    },
    [slotRef]
  );

  return {
    hasActiveSendSession,
    joinedSendPending: handoff === 'adopted',
    processSendSession,
    startSendSession,
    restoreText,
  };
};
