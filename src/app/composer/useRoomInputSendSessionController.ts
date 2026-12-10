import {
  MutableRefObject,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useStore } from 'jotai';
import { IContent, MatrixClient, RelationType, Room } from 'matrix-js-sdk';
import { Descendant, Editor } from 'slate';
import { resetEditor, resetEditorHistory, restoreEditorContent } from '../editor/utils';
import {
  IReplyDraft,
  roomUploadAtomFamily,
  threadViewVoiceComposersAtom,
  voiceComposerKey,
} from './roomInputDrafts';
import { resolveCanonicalThreadRootId } from '../event-store/threads/threadRouteUtils';
import { useInConversationView } from '../navigation/conversationView';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { isUploadItemReady, TUploadItem, Upload, UploadStatus } from '../matrix/state/upload';
import { hasPasteMarkerInText, type RoomInputAttachmentAccess } from './roomInputAttachmentAccess';
import { isTooLargeError, TUploadContent } from '../matrix/matrix';
import { isSignalBridgeRoom } from '../matrix/bridgeDetection';
import {
  buildLongTextPreview,
  contentBytes,
  MAX_EVENT_CONTENT_BYTES,
} from '../matrix/protocol/longText';
import { uploadLongTextSidecar } from '../matrix/send/longTextSidecarUpload';
import { discardFailedLocalEcho } from '../matrix/protocol/pendingLocalEcho';
import {
  createRoomInputSendSessionState,
  getRoomInputSendMode,
  getSubmissionMarker,
  getTextRelationForSendSession,
  getUploadRelationForSendSession,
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
import { getMessageRelation } from '../matrix/send/composeMessageRelation';
import {
  type ThreadForkRef,
  threadForkContent,
  threadForkDraftId,
} from '../event-store/threads/threadFork';

import {
  canSendSubmissionTextOnly,
  clearPendingSubmission,
  hasPendingSubmissionPane,
  hasSubmissionPasteMarker,
  publishPendingSubmission,
  readPendingSubmission,
  submissionCaption,
  type PendingSubmissionSnapshot,
  type SubmissionOrigin,
} from './pendingSubmissions';

export type PendingThread = {
  open: (submissionId: string) => boolean;
  isSelected?: (submissionId: string) => boolean;
  promote: (submissionId: string, roomId: string, rootEventId: string) => boolean;
};

type SubmissionProjection = {
  origin: SubmissionOrigin;
  thread?: PendingThread;
  paneOpened?: boolean;
};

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
  composerFallback?: Descendant[];
  composerContext: ComposerContext;
  replyCleared: boolean;
  signalBridgedRoom: boolean;
  failFast: boolean;
  uploads?: Upload[];
  onUploadSent?: (file: TUploadContent, rootEventId?: string) => void;
  beforeSend?: StartRoomInputSendSessionOptions['beforeSend'];
  onLocalEchoCreated?: StartRoomInputSendSessionOptions['onLocalEchoCreated'];
  onTextConsumed?: () => void;
  /** What the session uses of the composer that started it, taken at Send. */
  composer: SessionComposer;
  projection?: SubmissionProjection;
  publish?: (phase: PendingSubmissionSnapshot['phase'], error?: unknown) => void;
  error?: unknown;
  releasedFiles?: TUploadContent[];
  /** The thread its root opened (Compact): the session parks for that thread's composer. */
  openedThreadId?: string;
  /**
   * Parking key computed at send creation: a staged-draft key, or the originating composer's
   * `voiceComposerKey` (so a thread view taking over a room composer's send parks it back for
   * the room's composer when the view closes).
   */
  originParkKey?: string;
};

type ComposerContext = Pick<RoomInputSendContext, 'roomId' | 'threadId'>;

type SessionComposer = {
  attachments: RoomInputAttachmentAccess;
  buildUploadMessageContent: UseRoomInputSendSessionControllerOptions['buildUploadMessageContent'];
  clearReplyDraft: UseRoomInputSendSessionControllerOptions['clearReplyDraft'];
  retryUpload?: (item: TUploadItem) => void;
  /** Puts a caption back: in the editor while it shows `context`, else in its stored draft. */
  restoreText: (context: ComposerContext, fragment: Descendant[]) => void;
  restoreStoredText?: UseRoomInputSendSessionControllerOptions['restoreComposerFallbackForRoom'];
  /**
   * Reports a sent room message, only while the composer is mounted and shows `context`: true when
   * that opened the message's thread.
   */
  reportSent: (context: ComposerContext, eventId: string) => boolean;
  /** False once the composer unmounted: no one can retry the session's files then. */
  mounted: () => boolean;
};

/**
 * The sends of one composer: the session going out, the sends queued behind it, and the texts
 * sent beside one that waits for the person. It outlives the composer: as the composer unmounts
 * with a send under way, the slot is parked under the composer's key (`voiceComposerKey`), and
 * the next composer mounting for that key takes it over.
 */
type SendSlot = {
  session?: SendSession;
  processing?: SendSession;
  queued: {
    start: () => void;
    adoptFiles: (attachments: RoomInputAttachmentAccess) => void;
    submissionId?: string;
    files?: TUploadContent[];
    skipFiles: TUploadContent[];
  }[];
  pendingIds: string[];
  textsBeside: Promise<void>;
  /** Ends the session's watch of its uploads. */
  stopWatching?: () => void;
  listeners: Set<() => void>;
  /** The session came from a composer that unmounted. */
  adopted: boolean;
  /** Takes the slot out of the parked ones. */
  unpark?: () => void;
  /** Parks the slot again under the key of the session it holds now. */
  repark?: () => void;
  /** Starts a send with the composer holding the slot, for the sends queued in it. */
  start?: (
    options: StartRoomInputSendSessionOptions,
    slot: SendSlot,
    files?: readonly TUploadContent[]
  ) => Promise<void>;
};

/**
 * Reports a sent room message from the session's composer. The thread it opens is marked first:
 * opening it can unmount that composer at once, which parks the session for that thread.
 */
const reportSentFromSession = (session: SendSession, eventId: string, slot?: SendSlot) => {
  const paneOpened = session.projection?.paneOpened;
  if (paneOpened && (session.openedThreadId || session.rootEventId !== eventId)) return;

  session.openedThreadId = eventId;
  const opened = paneOpened
    ? session.projection?.thread?.promote(session.submissionId, session.roomId, eventId)
    : session.composer.reportSent(session.composerContext, eventId);
  if (!opened) session.openedThreadId = undefined;
  else if (paneOpened) slot?.repark?.();
};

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

const createSendSlot = (): SendSlot => ({
  queued: [],
  pendingIds: [],
  textsBeside: Promise.resolve(),
  listeners: new Set(),
  adopted: false,
});

// Per client: the slots parked by composer key, and the slots with a session going out.
const parkedSlots = new WeakMap<MatrixClient, Map<string, SendSlot>>();
const busySlots = new WeakMap<MatrixClient, Set<SendSlot>>();

const ofClient = <T>(map: WeakMap<MatrixClient, T>, mx: MatrixClient, create: () => T): T => {
  if (!map.has(mx)) map.set(mx, create());
  return map.get(mx) as T;
};
const parkedSlotsOf = (mx: MatrixClient) =>
  ofClient(parkedSlots, mx, () => new Map<string, SendSlot>());
// Per client: the composers to tell when a slot parks for another composer, so a mounted one can
// take it over.
const parkListeners = new WeakMap<MatrixClient, Set<() => void>>();
const parkListenersOf = (mx: MatrixClient) => ofClient(parkListeners, mx, () => new Set());
const parkVersions = new WeakMap<MatrixClient, number>();
const busySlotsOf = (mx: MatrixClient) => ofClient(busySlots, mx, () => new Set());

const notifySlot = (slot: SendSlot) => {
  slot.pendingIds = [
    ...(slot.session?.publish ? [slot.session.submissionId] : []),
    ...slot.queued.flatMap(({ submissionId }) => (submissionId ? [submissionId] : [])),
  ];
  slot.listeners.forEach((listener) => listener());
};

const sameComposerContext = (a: ComposerContext, b: ComposerContext): boolean =>
  a.roomId === b.roomId && a.threadId === b.threadId;

/** Move a claim to the adopting composer, leaving files already on its board in place. */
const transferUploadClaims = (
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
  submissionId?: string;
  projection?: SubmissionProjection;
  /** Released by an earlier submission; a queued caption must not claim them. */
  skipFiles?: TUploadContent[];
  textContent?: IContent;
  midTurnMode?: MidTurnMode;
  /** True when `midTurnMode` was explicitly picked from the Send menu rather than defaulted. */
  explicitMidTurnMode?: boolean;
  rootModel?: ThreadModelContent | null;
  batch?: {
    fileItems: TUploadItem[];
    uploads?: Upload[];
  };
  context?: RoomInputSendContext;
  completeWithinCall?: boolean;
  composerFallback?: Descendant[];
  composerContext?: ComposerContext;
  composerAlreadyReset?: boolean;
  onUploadSent?: (file: TUploadContent, rootEventId?: string) => void;
  /**
   * Asked for this send, with the room it goes to, just before its text message goes out, after
   * anything it waited for (its long-text upload): false sends nothing, and the text returns to
   * the composer.
   */
  beforeSend?: (room: Room) => boolean;
  /**
   * Hears of the local echo of this send's text message, in the room it goes to, as it is made:
   * also after the composer has gone, or shows another room.
   */
  onLocalEchoCreated?: (eventId: string, room: Room) => void;
  /**
   * Invoked once when this send's text is handed off to Matrix (local echo / send completed) OR
   * restored via `composerFallback`, OR when `textContent` is undefined and the send finishes.
   */
  onTextConsumed?: () => void;
};

export type RoomInputReplyDraftContext = Pick<RoomInputSendContext, 'roomId' | 'replyDraft'>;

type UseRoomInputSendSessionControllerOptions = {
  mx: MatrixClient;
  retryUpload?: (item: TUploadItem) => void;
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
  restoreRootModelDraft?: (room: Room, content: ThreadModelContent) => void;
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
    | 'uploads'
    | 'onUploadSent'
    | 'beforeSend'
    | 'onLocalEchoCreated'
    | 'onTextConsumed'
    | 'composer'
    | 'projection'
  > & { submissionId?: string }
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
    submissionId: fields.submissionId,
    holdTextOnFailure: fields.projection?.paneOpened,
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
  content: IContent,
  relation: IContent['m.relates_to'] | undefined
): Promise<{
  content: IContent;
  relation: IContent['m.relates_to'] | undefined;
  settleFork?: (rootId?: string) => void;
}> => {
  const fork = relation ? undefined : session.forkStart;
  if (!fork) {
    if (relation) return { content: { ...content, 'm.relates_to': relation }, relation };
    const pick = !content['m.relates_to'] ? session.rootModel : undefined;
    return { content: pick ? { ...content, ...pick } : content, relation };
  }
  const place = await placeInFork(fork);
  if ('rootId' in place) {
    const joined = getMessageRelation(undefined, undefined, place.rootId);
    return { content: { ...content, 'm.relates_to': joined }, relation: joined };
  }
  return {
    content: { ...content, ...threadForkContent(fork.ref, session.roomId) },
    relation,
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

const consumeSessionText = (session: SendSession) => {
  const callback = session.onTextConsumed;
  session.onTextConsumed = undefined;
  callback?.();
};

const restoreComposerFallback = (session: SendSession, accountExit = false) => {
  // A caption that failed before it had a row of its own (its long-text file did not
  // upload, or an earlier upload of a lifecycle-complete send failed) goes back into the
  // composer instead of parking in the session: by then the uploads have left the board, so
  // the board's Send-again affordance that resumes a blocked session no longer exists.
  session.textPending = false;
  const fragment = session.composerFallback;
  session.composerFallback = undefined;
  if (fragment) {
    const { roomId, threadId } = session.composerContext;
    if (accountExit) session.composer.restoreStoredText?.(roomId, fragment, threadId);
    else session.composer.restoreText(session.composerContext, fragment);
  }
  consumeSessionText(session);
};

const getSessionUploads = (session: SendSession): [Upload[], TUploadContent[]] => {
  const { staged, enrolled, uploads } = session.composer.attachments.snapshot(session.roomId);
  const activeFiles = new Set([...staged, ...enrolled].map((fileItem) => fileItem.file));
  return [session.uploads ?? uploads, Array.from(activeFiles)];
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
  const { staged, enrolled, uploads } = session.composer.attachments.snapshot(session.roomId);
  const itemsByFile = new Map([...enrolled, ...staged].map((item) => [item.file, item]));
  const uploadMap = new Map((session.uploads ?? uploads).map((upload) => [upload.file, upload]));
  const droppedFiles = session.orderedFiles.filter(
    (file) =>
      !(
        session.holdTextOnFailure &&
        !session.firstSendStarted &&
        file === session.orderedFiles[0]
      ) &&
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

// Queued texts go out one at a time once the session is done, and all of them at once when it
// can only go on after the person retries an attachment: they never wait for that.
const releaseQueuedSends = (sendSlot: SendSlot) => {
  const session = sendSlot.session;
  if (sendSlot.queued.length === 0) return;
  if (!session) {
    // A queued send can lose its last file before its turn. Keep going until one starts.
    while (!sendSlot.session && sendSlot.queued.length > 0) {
      sendSlot.queued.shift()?.start();
    }
    if (!sendSlot.session) sendSlot.unpark?.();
  } else if (isSessionStalled(session)) {
    sendSlot.queued.splice(0).forEach(({ start }) => start());
  } else {
    return;
  }
  notifySlot(sendSlot);
};

export const useRoomInputSendSessionController = ({
  mx,
  retryUpload,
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
  buildUploadMessageContent,
  restoreComposerFallbackForRoom,
  onRoomMessageSent,
  forkFrom,
  takeRootModelDraft,
  restoreRootModelDraft,
  stagedDraftKey,
}: UseRoomInputSendSessionControllerOptions): {
  hasActiveSendSession: () => boolean;
  pendingSubmissionIds: readonly string[];
  /** A send this composer took over from one that unmounted is still going out. */
  joinedSendPending: boolean;
  processSendSession: () => Promise<void>;
  startSendSession: (options?: StartRoomInputSendSessionOptions) => Promise<void>;
  /** Puts text that was not sent back: into the editor while it shows `context`, else its draft. */
  restoreText: (context: ComposerContext, fragment: Descendant[]) => void;
} => {
  const store = useStore();
  const threadView = useInConversationView();
  const [slot, setSlot] = useState(createSendSlot);
  const slotRef = useRef(slot);
  slotRef.current = slot;
  // A fork draft keeps its text, and its sends' text to put back, apart from its thread's. Its sends
  // share one start (ThreadView keeps the draft's reference as one object while it shows).
  const composerThreadId = forkFrom ? threadForkDraftId(forkFrom) : threadId;
  const forkStart = useMemo<ForkStart | undefined>(
    () => (forkFrom ? { ref: forkFrom } : undefined),
    [forkFrom]
  );
  const composerKey =
    stagedDraftKey ?? voiceComposerKey({ roomId, threadId: composerThreadId, threadView });
  const composerKeyRef = useLatestRef(composerKey);
  const composerContextRef = useRef({ roomId, threadId: composerThreadId });
  composerContextRef.current = { roomId, threadId: composerThreadId };
  const onRoomMessageSentRef = useLatestRef(onRoomMessageSent);

  const isMounted = useCallback(() => mountedRef?.current ?? true, [mountedRef]);
  const showsContext = useCallback(
    (context: ComposerContext) =>
      isMounted() &&
      composerContextRef.current.roomId === context.roomId &&
      composerContextRef.current.threadId === context.threadId,
    [isMounted]
  );
  const restoreText = useCallback(
    (context: ComposerContext, fragment: Descendant[]) => {
      if (showsContext(context)) restoreEditorContent(editor, fragment);
      else restoreComposerFallbackForRoom?.(context.roomId, fragment, context.threadId);
    },
    [editor, restoreComposerFallbackForRoom, showsContext]
  );
  // A composer that went, or shows another room or thread, does not open the sent thread.
  const reportSent = useCallback(
    (context: ComposerContext, eventId: string) =>
      showsContext(context) && onRoomMessageSentRef.current?.(eventId) === true,
    [onRoomMessageSentRef, showsContext]
  );

  const sendSessionText = useCallback(
    async (session: SendSession, slot?: SendSlot) => {
      if (!session.textContent) return;

      const textContent = session.midTurnMode
        ? { ...session.textContent, [MID_TURN_MODE_KEY]: session.midTurnMode }
        : session.textContent;
      const { content, relation, settleFork } = await placeMessage(
        session,
        textContent,
        getTextRelationForSendSession(session)
      );
      const awaitRootConfirmation =
        session.projection?.paneOpened && !session.rootEventId && !relation;
      const markedContent = withSubmissionMarker(session, content, undefined);
      // Content too large for one event goes as a long-text sidecar, as MindRoom's long replies do.
      // A failed upload throws before anything is sent, so the text returns to the composer.
      let eventContent: IContent;
      try {
        eventContent =
          contentBytes(markedContent) <= MAX_EVENT_CONTENT_BYTES
            ? markedContent
            : await uploadLongTextSidecar(
                mx,
                session.room,
                markedContent,
                buildLongTextPreview(markedContent)
              );
        if (session.cancelled || session.beforeSend?.(session.room) === false) {
          throw new BeforeSendRefusedError();
        }
      } catch (error) {
        settleFork?.();
        throw error;
      }
      if (!relation) session.rootModel = undefined;
      const txnId = mx.makeTxnId();
      session.firstSendStarted = true;
      const sendPromise = mx.sendMessage(session.roomId, eventContent as never, txnId);
      session.publish?.('sending');
      sendPromise.then(
        (response) => settleFork?.(response.event_id),
        () => settleFork?.()
      );
      const localEvent = session.room.getEventForTxnId(txnId);
      const localEventId = localEvent?.getId();
      let roomMessageSentNotified = false;

      const notifyRoomMessageSent = (eventId: string | undefined) => {
        if (!eventId || roomMessageSentNotified || session.cancelled) return;

        const sentEventIdToNotify = getRoomMessageSentNotificationEventId({
          eventId,
          relation,
          replyDraft: session.replyDraft,
          threadId: session.threadId,
        });
        if (!sentEventIdToNotify) return;

        roomMessageSentNotified = true;
        if (session.projection?.paneOpened && !session.rootEventId) {
          session.rootEventId = sentEventIdToNotify;
        }
        reportSentFromSession(session, sentEventIdToNotify, slot);
        if (session.rootEventId) session.publish?.('sent');
      };

      if (!awaitRootConfirmation && localEventId === `~${session.roomId}:${txnId}`) {
        if (!relation && session.sentFiles.size === 0) {
          session.onLocalEchoCreated?.(localEventId, session.room);
        }
        notifyRoomMessageSent(localEventId);
      }

      const sent = sendPromise.then((response) => {
        notifyRoomMessageSent(response.event_id);
      });
      if (localEvent && !awaitRootConfirmation) {
        // The message has its own row from here on: pending, then sent, or "Not sent" with Retry
        // and Delete. So the session does not wait for the server, and the client's queue sends
        // the next message after this one.
        sent.catch(() => undefined);
      } else {
        // Without a row of its own, a failed text goes back to the composer.
        await sent.catch((error: unknown) => {
          if (awaitRootConfirmation) discardFailedLocalEcho(mx, localEvent);
          throw error;
        });
      }

      session.textPending = false;
      consumeSessionText(session);
      clearReplyDraftForSession(session);
    },
    [mx]
  );

  const sendSessionUpload = useCallback(
    async (
      session: SendSession,
      file: TUploadContent,
      mxc: string,
      isRoot: boolean,
      slot: SendSlot
    ) => {
      const { attachments, buildUploadMessageContent } = session.composer;
      const { staged, enrolled } = attachments.snapshot(session.roomId);
      const fileItem =
        staged.find((item) => item.file === file) ?? enrolled.find((item) => item.file === file);
      if (!fileItem) {
        throw new Error('Missing upload item for send session.');
      }

      const content = await buildUploadMessageContent(fileItem, mxc, session.signalBridgedRoom);
      const contentWithMidTurn = session.midTurnMode
        ? { ...content, [MID_TURN_MODE_KEY]: session.midTurnMode }
        : content;
      const {
        content: contentWithRelation,
        relation,
        settleFork,
      } = await placeMessage(
        session,
        contentWithMidTurn,
        getUploadRelationForSendSession(session, isRoot)
      );
      // An upload retried while this file built or waited for its fork holds it back, as
      // resolveRoomInputSendStep does: the file stays unsent, gives up its place as the fork's
      // start, and the session builds and places it again once nothing uploads.
      if (isRoomInputSendSessionUploading(session, ...getSessionUploads(session))) {
        settleFork?.();
        return;
      }
      if (session.cancelled || session.beforeSend?.(session.room) === false) {
        settleFork?.();
        throw new BeforeSendRefusedError();
      }
      if (!relation) session.rootModel = undefined;
      const txnId = mx.makeTxnId();
      const markedContent = withSubmissionMarker(session, contentWithRelation, file);
      session.firstSendStarted = true;
      const sending = mx.sendMessage(session.roomId, markedContent as never, txnId);
      session.publish?.('sending');
      const response = await sending.catch((error: unknown) => {
        settleFork?.();
        // The composer keeps the attachment to send again; drop the unsent echo.
        discardFailedLocalEcho(mx, session.room.getEventForTxnId(txnId));
        throw error;
      });
      settleFork?.(response.event_id);
      if (session.cancelled) return;
      const sentEventIdToNotify = getRoomMessageSentNotificationEventId({
        eventId: response.event_id,
        relation,
        replyDraft: session.replyDraft,
        threadId: session.threadId,
      });

      session.sentFiles.add(file);
      session.failedFiles.delete(file);
      if (session.mode === 'auto-thread-upload-root' && isRoot) {
        // A root that joined a fork another message started keeps that thread for the rest.
        session.rootEventId =
          relation?.rel_type === RelationType.Thread && relation.event_id
            ? relation.event_id
            : response.event_id;
      }
      if (session.projection?.paneOpened) {
        session.rootEventId ??= sentEventIdToNotify;
        if (session.rootEventId) {
          reportSentFromSession(session, session.rootEventId, slot);
          session.publish?.('sent');
        }
      }
      session.onUploadSent?.(file, session.rootEventId);
      clearReplyDraftForSession(session);
      // The composer that took the send over meanwhile holds the file now.
      session.composer.attachments.remove(session.roomId, [file]);
      if (!session.projection?.paneOpened && sentEventIdToNotify) {
        reportSentFromSession(session, sentEventIdToNotify);
      }
    },
    [mx]
  );

  const clearSendSession = useCallback(
    (sendSlot: SendSlot, accountExit = false) => {
      const session = sendSlot.session;
      sendSlot.session = undefined;
      busySlotsOf(mx).delete(sendSlot);
      sendSlot.stopWatching?.();
      sendSlot.stopWatching = undefined;
      sendSlot.adopted = false;
      if (sendSlot.queued.length === 0) sendSlot.unpark?.();
      if (session) {
        if (session.cancelled && !session.firstSendStarted && !accountExit && session.rootModel) {
          restoreRootModelDraft?.(session.room, session.rootModel);
        }
        if (session.cancelled || (session.holdTextOnFailure && session.textPending)) {
          session.releasedFiles ??= session.orderedFiles;
        }
        if (session.textPending && (session.holdTextOnFailure || session.cancelled)) {
          restoreComposerFallback(session, accountExit);
        }
        session.composer.attachments.clearEnrollment(session.orderedFiles);
        if (!session.textPending) consumeSessionText(session);
        clearPendingSubmission(mx, session.submissionId);
      }
      notifySlot(sendSlot);
    },
    [mx, restoreRootModelDraft]
  );

  const processSendSession = useCallback(
    async (sendSlot: SendSlot = slotRef.current) => {
      const session = sendSlot.session;
      if (!session || sendSlot.processing === session) return;

      sendSlot.processing = session;
      try {
        while (sendSlot.session === session) {
          if (!session.failFast) releaseTooLargeUploads(session);

          const [uploads, activeFiles] = getSessionUploads(session);
          const step = resolveRoomInputSendStep(session, uploads, activeFiles);

          if (step.kind === 'wait') {
            const stalled = isSessionStalled(session);
            // A stalled session needs either its composer or its local pane to act on it.
            if (
              stalled &&
              !session.composer.mounted() &&
              !hasPendingSubmissionPane(mx, session.submissionId) &&
              !session.projection?.thread?.isSelected?.(session.submissionId)
            ) {
              clearSendSession(sendSlot);
            } else {
              const failed = uploads.find(
                (upload): upload is Extract<Upload, { status: UploadStatus.Error }> =>
                  upload.status === UploadStatus.Error && session.orderedFiles.includes(upload.file)
              );
              session.publish?.(stalled ? 'failed' : 'uploading', session.error ?? failed?.error);
            }
            return;
          }
          if (step.kind === 'complete') {
            clearSendSession(sendSlot);
            return;
          }

          session.publish?.('sending');
          if (step.kind === 'send-text') {
            try {
              await sendSessionText(session, sendSlot);
            } catch (error) {
              if (session.cancelled) return;
              if (
                session.projection?.paneOpened &&
                !session.rootEventId &&
                !(error instanceof BeforeSendRefusedError)
              ) {
                session.holdTextOnFailure = true;
                session.blockedRoot = true;
                session.error = error;
                continue;
              }
              // Only a text that never got a row of its own fails here.
              restoreComposerFallback(session);
              if (session.failFast) {
                throw error;
              }
              if (error instanceof BeforeSendRefusedError) {
                clearSendSession(sendSlot);
                return;
              }
            }
            continue;
          }

          try {
            await sendSessionUpload(session, step.file, step.mxc, step.isRoot, sendSlot);
          } catch (error) {
            if (session.cancelled) return;
            if (session.failFast) {
              throw error;
            }
            if (error instanceof BeforeSendRefusedError) {
              if (session.textPending) restoreComposerFallback(session);
              clearSendSession(sendSlot);
              return;
            }
            if (step.isRoot || (session.holdTextOnFailure && !session.rootEventId)) {
              // The caption goes on without it (resolveRoomInputSendStep).
              session.blockedRoot = true;
              session.error = error;
              continue;
            }
            session.failedFiles.add(step.file);
          }
        }
      } finally {
        if (sendSlot.processing === session) {
          sendSlot.processing = undefined;
          releaseQueuedSends(sendSlot);
        }
      }
    },
    [sendSessionText, sendSessionUpload, clearSendSession, mx]
  );

  const parkSlot = useCallback(
    (target: SendSlot, notifyAlways: boolean) => {
      target.unpark?.();
      const { session: held } = target;
      let key = held?.originParkKey ?? composerKeyRef.current;
      if (held?.openedThreadId) {
        const confirmedPaneKey = voiceComposerKey({
          roomId: held.roomId,
          threadId: held.openedThreadId,
          threadView: true,
        });
        // A promoted pane already chose this thread, even if its composer hasn't mounted yet.
        // Once that composer closes, fall back to the normal room/view parking policy.
        const threadKey =
          held.projection?.paneOpened && composerKeyRef.current !== confirmedPaneKey
            ? confirmedPaneKey
            : openedThreadParkKey(
                held.room,
                held.roomId,
                held.openedThreadId,
                store.get(threadViewVoiceComposersAtom).map((entry) => entry.key)
              );
        if (threadKey) key = threadKey;
      }
      // A key another send still waits under stays that send's.
      const parked = parkedSlotsOf(mx);
      if (parked.get(key)?.session) return;
      parked.set(key, target);
      target.unpark = () => {
        if (parked.get(key) === target) parked.delete(key);
      };
      // A send handed to another composer (a thread's view, back to the room's, or started after
      // unmount) finds it mounted already: tell it.
      if (notifyAlways || key !== composerKeyRef.current) {
        parkVersions.set(mx, (parkVersions.get(mx) ?? 0) + 1);
        parkListenersOf(mx).forEach((listener) => listener());
      }
    },
    [composerKeyRef, mx, store]
  );

  const startSendSession = useCallback(
    async (
      {
        submissionId,
        projection,
        skipFiles,
        textContent,
        midTurnMode,
        explicitMidTurnMode = false,
        rootModel,
        batch,
        context,
        completeWithinCall = false,
        composerFallback,
        composerContext,
        composerAlreadyReset = false,
        onUploadSent,
        beforeSend,
        onLocalEchoCreated,
        onTextConsumed,
      }: StartRoomInputSendSessionOptions = {},
      sendSlot: SendSlot = slotRef.current,
      queuedFiles?: readonly TUploadContent[]
    ) => {
      // The session takes what it needs of this composer now: it may outlive it.
      const composer: SessionComposer = {
        attachments,
        buildUploadMessageContent,
        clearReplyDraft,
        restoreText,
        restoreStoredText: restoreComposerFallbackForRoom,
        retryUpload,
        reportSent,
        mounted: isMounted,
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
      let activeSlot = sendSlot;
      if (
        activeSlot === slotRef.current &&
        ((composerContext &&
          (!sameComposerContext(composerContext, composerContextRef.current) ||
            (activeSlot.session &&
              !sameComposerContext(activeSlot.session.composerContext, composerContext)))) ||
          (activeSlot.session &&
            isSessionStalled(activeSlot.session) &&
            (queuedFiles?.length ?? batch?.fileItems.length ?? 0) > 0))
      ) {
        activeSlot = createSendSlot();
        activeSlot.repark = () => parkSlot(activeSlot, true);
      }
      const restoreResetFallback = () => {
        if (composerAlreadyReset && composerFallback) {
          restoreText(targetComposerContext, composerFallback);
        }
        if (queuedFiles && rootModel) restoreRootModelDraft?.(context?.room ?? room, rootModel);
        if (submissionId) clearPendingSubmission(mx, submissionId);
        onTextConsumed?.();
      };
      const { staged, enrolled, uploads } = attachments.snapshot(context?.roomId);
      const selectCandidates = () => {
        // A file belongs to at most one active or queued send. Use the live board copy at start.
        const heldFiles = new Set([
          ...(skipFiles ?? []),
          ...(batch ? [] : enrolled.map((item) => item.file)),
        ]);
        for (const busy of new Set([...busySlotsOf(mx), activeSlot])) {
          busy.session?.orderedFiles.forEach((file) => heldFiles.add(file));
          busy.queued.forEach(({ files }) => files?.forEach((file) => heldFiles.add(file)));
        }
        // Prepared batches can outlive a card's removal while waiting in the queue.
        return (queuedFiles ? staged : (batch?.fileItems ?? staged)).filter(
          (item) =>
            isUploadItemReady(item) &&
            !heldFiles.has(item.file) &&
            (!queuedFiles || queuedFiles.includes(item.file))
        );
      };
      const existingSession = activeSlot.session;
      if (existingSession) {
        if (completeWithinCall) {
          restoreResetFallback();
          throw new Error(LIFECYCLE_COMPLETE_ACTIVE_SESSION_ERROR);
        }
        if (hasRoomInputSendFailures(existingSession) && !composerAlreadyReset) {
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
        const queuedId = projection ? submissionId : undefined;
        const queuedItems = queuedId ? selectCandidates() : undefined;
        const files = queuedItems?.map((item) => item.file);
        // Repeated presses without new text or files do not create a submission.
        if (!textContent && !(files?.length ?? batch?.fileItems.length)) {
          restoreResetFallback();
          return;
        }
        if (hasFailedPasteMarkerInText(textContent, staged)) {
          restoreResetFallback();
          return;
        }
        // The composer takes the message now, as it does any message; the reply draft the earlier
        // message took stays with that one.
        const nextFallback = textContent
          ? (composerFallback ?? structuredClone(editor.children))
          : undefined;
        if (textContent && !composerAlreadyReset) {
          resetEditor(editor);
          resetEditorHistory(editor);
          sendTypingStatus(false);
        }
        const nextContext = withForkStart(
          context ?? {
            roomId,
            room,
            threadId,
            replyDraft: replyDraft === existingSession.replyDraft ? undefined : replyDraft,
            threadingEnabled,
            signalBridgedRoom: isSignalBridgeRoom(room),
          },
          roomId,
          forkStart
        );
        const nextRootModel = acquireRootModel(
          nextContext,
          Boolean(files?.length ?? batch?.fileItems.length)
        );
        if (isSessionStalled(existingSession)) {
          if (submissionId) clearPendingSubmission(mx, submissionId);
          // The session waits for the person to retry an attachment; the text does not wait
          // with it and gets its row at once.
          const session = createSendSession(nextContext, [], {
            textContent,
            midTurnMode: resolvedMidTurnMode,
            rootModel: nextRootModel,
            composerFallback: nextFallback,
            composerContext: targetComposerContext,
            failFast: false,
            beforeSend,
            onLocalEchoCreated,
            onTextConsumed,
            composer,
          });
          const sending = activeSlot.textsBeside.then(() =>
            sendSessionText(session).catch(() => restoreComposerFallback(session))
          );
          activeSlot.textsBeside = sending;
          await sending;
          return;
        }
        // Otherwise it follows the message still going out, in order.
        let claimOwner = attachments;
        const releaseClaim = () => {
          if (files?.length) claimOwner.clearEnrollment(files);
        };
        const queued: SendSlot['queued'][number] = {
          submissionId: queuedId,
          files,
          skipFiles: [...(skipFiles ?? [])],
          adoptFiles: (next) => {
            if (claimOwner === next || !files?.length) return;
            const { roomId: targetRoomId } = nextContext;
            const items = claimOwner
              .snapshot(targetRoomId)
              .staged.filter((item) => files.includes(item.file));
            transferUploadClaims(claimOwner, next, targetRoomId, items);
            claimOwner = next;
          },
          start: () => {
            // The active session takes over enrollment synchronously, if the file is still staged.
            releaseClaim();
            activeSlot
              .start?.(
                {
                  submissionId,
                  projection,
                  skipFiles: [...queued.skipFiles, ...(existingSession.releasedFiles ?? [])],
                  textContent,
                  midTurnMode: resolvedMidTurnMode,
                  explicitMidTurnMode,
                  rootModel: nextRootModel ?? null,
                  batch,
                  context: nextContext,
                  composerFallback: nextFallback,
                  composerContext: targetComposerContext,
                  composerAlreadyReset: true,
                  onUploadSent,
                  beforeSend,
                  onLocalEchoCreated,
                  onTextConsumed,
                },
                activeSlot,
                files
              )
              .catch((error: unknown) => {
                // eslint-disable-next-line no-console
                console.warn('[room-input] could not send the queued message', error);
              });
          },
        };
        activeSlot.queued.push(queued);
        if (queuedItems?.length) attachments.enroll(queuedItems);
        if (queuedId && projection) {
          const cancel = (accountExit = false) => {
            const index = activeSlot.queued.indexOf(queued);
            if (index === -1) return;
            activeSlot.queued.splice(index, 1);
            releaseClaim();
            if (files?.length) {
              // Older callers may still read the board when their turn comes.
              activeSlot.queued.forEach((entry) => entry.skipFiles.push(...files));
            }
            clearPendingSubmission(mx, queuedId);
            if (nextFallback) restoreText(targetComposerContext, nextFallback);
            if (!accountExit && nextRootModel) {
              restoreRootModelDraft?.(nextContext.room, nextRootModel);
            }
            onTextConsumed?.();
            notifySlot(activeSlot);
          };
          publishPendingSubmission(
            store,
            mx,
            {
              submissionId: queuedId,
              origin: projection.origin,
              roomId: nextContext.roomId,
              composerContext: targetComposerContext,
              mode: getRoomInputSendMode({
                ...nextContext,
                attachmentCount: files?.length ?? 0,
                hasText: Boolean(textContent),
              }),
              captionPreview: submissionCaption(textContent),
              orderedFiles: files ?? [],
              phase: 'uploading',
              firstSendStarted: false,
              canSendTextOnly: false,
              cancel: () => cancel(),
            },
            { onAccountExit: () => cancel(true) }
          );
        }
        notifySlot(activeSlot);
        return;
      }

      const uploadByFile = new Map(
        (batch?.uploads ?? uploads).map((upload) => [upload.file, upload])
      );
      const candidateItems = selectCandidates();
      const isDroppedTooLarge = (fileItem: TUploadItem) =>
        !projection?.paneOpened &&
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
      if (sendFiles.length === 0 && !textContent) {
        restoreResetFallback();
        return;
      }
      if (hasFailedPasteMarkerInText(textContent, staged)) {
        restoreResetFallback();
        return;
      }
      attachments.enroll(sendItems);

      const sendContext = withForkStart(
        context ?? {
          roomId,
          room,
          threadId,
          replyDraft,
          threadingEnabled,
          signalBridgedRoom: isSignalBridgeRoom(room),
        },
        roomId,
        forkStart
      );
      const waitingOnFiles = sendFiles.some((file) => {
        const status = uploadByFile.get(file)?.status;
        return (
          status === UploadStatus.Loading || status === UploadStatus.Idle || status === undefined
        );
      });
      const session = createSendSession(sendContext, sendFiles, {
        submissionId,
        projection:
          projection && (waitingOnFiles || readPendingSubmission(mx, submissionId))
            ? projection
            : undefined,
        textContent,
        midTurnMode: resolvedMidTurnMode,
        rootModel: acquireRootModel(sendContext, sendFiles.length > 0),
        composerContext: targetComposerContext,
        failFast: completeWithinCall,
        uploads: batch?.uploads,
        onUploadSent,
        beforeSend,
        onLocalEchoCreated,
        onTextConsumed,
        composer,
      });
      session.originParkKey =
        stagedDraftKey ?? voiceComposerKey({ ...targetComposerContext, threadView });
      activeSlot.session = session;
      busySlotsOf(mx).add(activeSlot);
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
        session.composerFallback = composerFallback ?? structuredClone(editor.children);
        if (!composerAlreadyReset) {
          // Start the editor over, and stop the typing indicator, now that its text is captured.
          resetEditor(editor);
          resetEditorHistory(editor);
          sendTypingStatus(false);
        }
      }
      if (session.projection) {
        const { submissionId: id } = session;
        const isCurrent = () => activeSlot.session === session && !session.cancelled;
        const abort = (accountExit: boolean) => {
          if (!isCurrent()) return;
          session.cancelled = true;
          clearSendSession(activeSlot, accountExit);
          if (activeSlot.processing === session) activeSlot.processing = undefined;
          if (!accountExit) releaseQueuedSends(activeSlot);
        };
        const owner = {
          onAccountExit: () => abort(true),
          onPaneClosed: () => {
            void processSendSession(activeSlot);
          },
        };
        const cancel = () => {
          if (!session.firstSendStarted) abort(false);
        };
        const canSendTextOnly = () =>
          !session.firstSendStarted &&
          session.textPending &&
          canSendSubmissionTextOnly(session.textContent);
        const sendTextOnly = () => {
          if (
            !isCurrent() ||
            !canSendTextOnly() ||
            readPendingSubmission(mx, id)?.phase !== 'failed'
          )
            return;
          const files = session.orderedFiles;
          session.releasedFiles = files;
          session.orderedFiles = [];
          session.blockedRoot = false;
          session.failedFiles.clear();
          session.holdTextOnFailure = false;
          session.composer.attachments.clearEnrollment(files);
          void processSendSession(activeSlot);
        };
        const retryableFiles = () => {
          const [uploads] = getSessionUploads(session);
          return new Set(
            uploads.flatMap((upload) =>
              upload.status === UploadStatus.Error &&
              session.orderedFiles.includes(upload.file) &&
              !isTooLargeError(upload.error)
                ? [upload.file]
                : []
            )
          );
        };
        const retry = () => {
          if (!isCurrent() || readPendingSubmission(mx, id)?.phase !== 'failed') return;
          session.blockedRoot = false;
          session.failedFiles.clear();
          session.error = undefined;
          const files = retryableFiles();
          session.composer.attachments.snapshot(session.roomId).staged.forEach((item) => {
            if (files.has(item.file)) session.composer.retryUpload?.(item);
          });
          void processSendSession(activeSlot);
        };
        session.publish = (phase, error) => {
          if (!isCurrent()) return;
          const actionable =
            phase === 'failed' &&
            (session.projection?.paneOpened ||
              (!session.firstSendStarted && !hasSubmissionPasteMarker(session.textContent)));
          const previous = readPendingSubmission(mx, id);
          if (
            phase === 'uploading' &&
            previous?.phase === phase &&
            previous.cancel === cancel &&
            previous.orderedFiles === session.orderedFiles
          )
            return;
          const textOnly = actionable && canSendTextOnly();
          publishPendingSubmission(
            store,
            mx,
            {
              submissionId: id,
              origin: session.projection!.origin,
              roomId: session.roomId,
              composerContext: session.composerContext,
              mode: session.mode,
              captionPreview: submissionCaption(session.textContent),
              orderedFiles: session.orderedFiles,
              phase,
              rootEventId: session.rootEventId,
              firstSendStarted: session.firstSendStarted,
              canSendTextOnly: textOnly,
              error,
              cancel:
                !session.firstSendStarted && (phase !== 'failed' || actionable)
                  ? cancel
                  : undefined,
              retry:
                actionable &&
                (session.blockedRoot || (session.composer.retryUpload && retryableFiles().size > 0))
                  ? retry
                  : undefined,
              sendTextOnly: textOnly ? sendTextOnly : undefined,
            },
            owner
          );
        };
        if (
          !session.projection.paneOpened &&
          waitingOnFiles &&
          session.mode !== 'existing-thread' &&
          !sendContext.replyDraft &&
          !textContent?.['m.relates_to'] &&
          !forkStart &&
          session.projection.thread?.open(id)
        ) {
          session.projection = { ...session.projection, paneOpened: true };
          session.holdTextOnFailure = true;
          // Start any file whose card has not mounted yet before the full-width pane takes over.
          sendItems.forEach((item) => {
            const status = uploadByFile.get(item.file)?.status;
            if (status === UploadStatus.Idle) composer.retryUpload?.(item);
          });
        }
        session.publish('uploading');
      } else if (submissionId) {
        clearPendingSubmission(mx, submissionId);
      }
      notifySlot(activeSlot);
      // A send queued in a parked slot or started off-context waits under its own key.
      activeSlot.repark?.();
      try {
        await processSendSession(activeSlot);
      } catch (error) {
        if (completeWithinCall && activeSlot.session === session) {
          if (session.textPending) {
            restoreComposerFallback(session);
          }
          clearSendSession(activeSlot);
        }
        throw error;
      }
      if (completeWithinCall && activeSlot.session === session) {
        clearSendSession(activeSlot);
        throw new Error(LIFECYCLE_COMPLETE_UNFINISHED_ERROR);
      }
    },
    [
      threadView,
      roomId,
      threadId,
      composerThreadId,
      forkStart,
      stagedDraftKey,
      takeRootModelDraft,
      restoreRootModelDraft,
      replyDraft,
      threadingEnabled,
      room,
      editor,
      sendTypingStatus,
      attachments,
      buildUploadMessageContent,
      clearReplyDraft,
      restoreText,
      restoreComposerFallbackForRoom,
      retryUpload,
      reportSent,
      isMounted,
      mx,
      store,
      parkSlot,
      processSendSession,
      sendSessionText,
      clearSendSession,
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

  slot.start = startSendSession;

  // A composer showing the key of one that unmounted with a send under way, as it mounts, moves
  // there or the send parks there, takes that send over: its board shows the files still to go,
  // which it can cancel or retry, and its sends follow that one.
  const parkVersion = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        const listeners = parkListenersOf(mx);
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      [mx]
    ),
    () => parkVersions.get(mx) ?? 0
  );
  // A composer with a send of its own takes another over once its own is done.
  const ownBusy = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        slot.listeners.add(listener);
        return () => slot.listeners.delete(listener);
      },
      [slot]
    ),
    () => !!slot.session || slot.queued.length > 0
  );
  useEffect(() => {
    const own = slotRef.current;
    if (own.session || own.queued.length > 0) return;
    const parked = parkedSlotsOf(mx).get(composerKey);
    const session = parked?.session;
    if (!parked || !session || session.failFast) return;
    parked.unpark?.();
    parked.unpark = undefined;
    parked.repark = undefined;
    const previous = session.composer.attachments;
    const { staged, enrolled } = previous.snapshot(session.roomId);
    const items = new Map(
      // The board's copy of a file is the newest.
      [...enrolled, ...staged]
        .filter(
          (item) => session.orderedFiles.includes(item.file) && !session.sentFiles.has(item.file)
        )
        .map((item) => [item.file, item])
    );
    session.composer = {
      ...session.composer,
      attachments,
      retryUpload,
      restoreText,
      reportSent,
      mounted: isMounted,
    };
    transferUploadClaims(previous, attachments, session.roomId, [...items.values()]);
    parked.queued.forEach((entry) => entry.adoptFiles(attachments));
    parked.adopted = true;
    slotRef.current = parked;
    setSlot(parked);
  }, [
    attachments,
    composerKey,
    isMounted,
    mx,
    ownBusy,
    parkVersion,
    reportSent,
    restoreText,
    retryUpload,
  ]);

  // Unmounting with a send under way parks it for the next composer of the same key.
  // Always bind repark so a post-unmount send (such as background dictation) can park too.
  useEffect(
    () => () => {
      const current = slotRef.current;
      current.repark = () => parkSlot(current, true);
      if (current.session || current.queued.length > 0) {
        parkSlot(current, false);
      }
    },
    [parkSlot]
  );

  const joinedSendPending = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        slot.listeners.add(listener);
        return () => slot.listeners.delete(listener);
      },
      [slot]
    ),
    () => slot.adopted
  );

  const pendingSubmissionIds = useSyncExternalStore(
    useCallback(
      (listener: () => void) => {
        slot.listeners.add(listener);
        return () => slot.listeners.delete(listener);
      },
      [slot]
    ),
    () => slot.pendingIds
  );

  const hasActiveSendSession = useCallback(() => slotRef.current.session !== undefined, []);

  return {
    hasActiveSendSession,
    pendingSubmissionIds,
    joinedSendPending,
    processSendSession,
    startSendSession,
    restoreText,
  };
};
