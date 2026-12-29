import { useAgentTrustVersion } from '../../matrix/hooks/useAgentTrustVersion';
import React, {
  isValidElement,
  useCallback,
  useEffect,
  useReducer,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import { workflowRunCardUpdatedAt } from '../../messages/workflow-run/workflowRunLabels';
import { captionShowsHiddenPaste, PasteAttachmentsContext } from '../../messages/pasteAttachments';
import { useTranslation } from 'react-i18next';
import { Text, color, config, toRem } from 'folds';
import {
  EventStatus,
  RelationType,
  RoomStateEvent,
  type EventTimelineSet,
  type MatrixClient,
  type MatrixEvent,
  type Relations,
  type Room,
  type RoomState,
} from 'matrix-js-sdk';
import type { Editor } from 'slate';
import { ReactEditor } from 'slate-react';
import { useAtomValue, useSetAtom } from 'jotai';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useImagePackRooms } from '../../emoji/useImagePackRooms';
import { useKeyDown } from '../../lib/hooks/useKeyDown';
import { usePowerLevelsContext } from '../../matrix/hooks/usePowerLevels';
import { useRoomCreators } from '../../matrix/hooks/useRoomCreators';
import { useRoomPermissions } from '../../matrix/hooks/useRoomPermissions';
import { useRoomThreadMode } from '../../matrix/hooks/useRoomThreadMode';
import { useRoomNavigate } from '../../navigation/useRoomNavigate';
import { RoomSettingsPage } from '../../navigation/roomSettingsState';
import { useOpenRoomSettings } from '../../navigation/useRoomSettingsState';
import { useMessageLinkMatcher } from '../../plugins/messageLinks';
import { usePluginClientConfig } from '../../plugins/pluginConfig';
import { registeredPlugins } from '../../plugins/registry';
import { isEmptyEditor } from '../../editor/utils';
import { Reply } from '../../messages/reply/Reply';
import { MessageAside } from '../../messages/layout/MessageAside';
import { RenderMessageContent } from '../../messages/content/RenderMessageContent';
import { shouldShowSteeredSeam } from '../../messages/agent-run/steeredSeamVisibility';
import { SteeredSeam } from '../../messages/agent-run/SteeredSeam';
import { hasTextFilePreview } from '../../messages/content/MsgTypeRenderers';
import { getTextMessagePreviewUrls } from '../../messages/content/bodyUrls';
import { VoiceTranscript, VoiceTranscriptPending } from '../../messages/content/VoiceTranscript';
import { ReplyCards } from '../../messages/content/ReplyCards';
import { ModelChangeMarker } from '../../messages/ModelChangeMarker';
import { RenderBody } from '../../messages/content/RenderBody';
import { Reactions } from '../../messages/reactions/Reactions';
import { useDecryptionRepaint, type RowEventBuckets } from './useDecryptionRepaint';
import { useRoomMessageRenderers } from './useRoomMessageRenderers';
import { getRoomEventThreadOpenTarget } from '../../routes/roomDeepLink';
import { useSettingValue } from '../../preferences/useSettingValue';
import { useHour24Clock } from '../../preferences/useHour24Clock';
import { MessageLayout, settingsAtom, type Settings } from '../../preferences/settings';
import { composerReplyDraftAtom } from '../../composer/roomInputDrafts';
import { useConversationDraftView } from '../../navigation/conversationView';
import { roomToParentsAtom } from '../../matrix/state/roomToParents';
import { canEditMessageEvent } from '../../messages/edit/canEditMessageEvent';
import {
  getEditedEvent,
  getEventReactions,
  getLatestMessageContent,
  getPendingEdits,
  hasUndecryptedNewerEdit,
} from '../../matrix/room';
import { MessageEvent } from '../../matrix/types/room';
import { getAiRunInfo, readReplyPhase, readStreamStatus } from '../../matrix/protocol/aiRun';
import { getLongTextMxcUri } from '../../matrix/protocol/longText';
import { SOURCE_KIND_KEY } from '../../matrix/protocol/triggerWake';
import { MessageEditNotDecryptedContent } from '../../messages/content/FallbackContent';
import { Event, Message } from '../../messages/Message';
import { useMessageEditDraft } from '../../messages/edit/useMessageEditDraft';
import { getReplyTiming } from '../../messages/replyTiming';
import { CollapsibleMessage } from '../CollapsibleMessage';
import {
  getCollapsibleMessageMeasurementKey,
  getCollapsibleMessageMode,
  shouldForceCollapsibleMessageOverflow,
} from '../threadCollapsibleMessages';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { FailedSendActions } from '../../messages/FailedSendActions';
import { toggleReaction as sendReactionToggle } from '../../messages/reactions/reactionToggle';
import { isStopReactionCommand } from '../../matrix/protocol/stopReaction';
import { questionOptionReactionKeys } from '../../matrix/protocol/interactiveQuestion';
import { addRecentEmoji } from '../../emoji/recent-emoji-list';
import { getEmojiData, loadEmojiData } from '../../emoji/emojiData';
import { ApprovalHistory } from '../../approvals/ThreadApprovalControls';
import { ThreadSummaryMarker } from '../../messages/thread-summary/ThreadSummaryMarker';
import { getThreadSummaryInfo } from '../../matrix/protocol/threadSummary';
import { readAgentNoticeMarker } from '../../messages/agentNoticeMarker';
import { SnoozeEndedMarker } from '../../messages/SnoozeEndedMarker';
import { TriggerWakeMarker } from '../../messages/TriggerWakeMarker';
import { TodoPokeMarker } from '../../messages/TodoPokeMarker';
import { CompactionNoticeSeam } from '../../messages/agent-run/CompactionSeam';
import { getToolApprovalRenderContent } from '../../matrix/protocol/toolApproval';
import { renderThreadBadge } from '../ThreadBadge';
import { buildRoomTimelineReplyDraft } from '../roomTimelineReplyDraft';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import { forkTargetFor, type ThreadForkRef } from '../../event-store/threads/threadFork';
import { compareThreadRenderOrder } from '../../event-store/threads/threadRenderUtils';
import { eventBelongsToThread } from '../../event-store/threads/threadUtils';
import { forkPrefixThreadId, rowEditTimelineSet, rowEventRoom } from '../forkPrefixTimelineSet';
import { useStartThreadFork } from '../../threads/fork/useStartThreadFork';
import { ForkToRoomDialog } from '../../threads/fork/ForkToRoomDialog';
import { ThreadForksChip } from '../../threads/fork/ThreadForksChip';
import { useThreadForks } from '../../threads/fork/useThreadForks';
import { displayThreadReplyCount } from '../../threads/threadBadgeViewModel';
import { canPinRoomEvents } from '../../event-store/threads/threadPinning';
import { isPollStartEventType } from '../../event-store/polls/pollProtocol';
import { getLinkedTimelines } from '../../event-store/timeline/linkedTimelines';
import { genuineReplyEventId } from '../timelineRowFold';
import {
  getTimelineMessageKind,
  NOTICE_STATE_EVENT_TYPES,
  TEXT_MSGTYPES,
} from '../../event-store/timeline/timelineRowTypes';
import { ManualExpansionStateContext } from '../../messages/manualExpansionState';
import { LiveReplyMessageContent } from './LiveReplyMessageContent';
import { CollapsedTurn } from './CollapsedTurn';
import type { GetReaderScrollWait } from '../useReaderScrollWait';
import type { ThreadRecord } from '../../event-store/threads/types';
import type { QuietMarkerData, TimelineMessageData, TimelineMessageRow } from './types';
import { renderWorkflowRunShelfRow } from './renderWorkflowRunShelfRow';
import { renderPluginMessageGroupRow } from './renderPluginMessageGroupRow';
import { renderAttachmentSendContent } from './renderAttachmentSendContent';
import { getSendStateEvent, PENDING_SEND_STATUSES } from '../pluginMessageGroups';

const roomStateVersions = new WeakMap<RoomState, number>();
const getRoomStateVersion = (state: RoomState | undefined) => {
  if (!state?.on) return undefined;
  const version = roomStateVersions.get(state);
  if (version !== undefined) return version;
  // State changes can share a timestamp. Subscribe once without capturing a view or callback.
  const bump = () => roomStateVersions.set(state, roomStateVersions.get(state)! + 1);
  roomStateVersions.set(state, 0);
  state.on(RoomStateEvent.Events, bump);
  state.on(RoomStateEvent.Members, bump);
  return 0;
};

/**
 * The settings below come from the user's preferences; `hideActivity` keeps read receipts
 * private, so the rows show none either.
 */
type TimelineSettings = Pick<Settings, 'messageLayout' | 'messageSpacing' | 'hideActivity'>;

type UseTimelineMessageFeatureOptions = TimelineSettings & {
  room: Room;
  /** In a cross-room fork draft, the destination room that "Fork from here" targets. */
  forkTargetRoom?: Room;
  editor: Editor;
  threadId?: string;
  onOpenThread?: (threadId: string) => void;
  showThreadRepliesInRoom: boolean;
  onStartEdit?: () => void;
  recommendationShortcut?: boolean;
  getReaderScrollWait?: GetReaderScrollWait;
  /** Persistent expansion choices shared across room surface switches (`useTimelineExpansionState`). */
  expansionState?: TimelineExpansionState;
};

/**
 * The user's latest editable message among `events` (newest last), when the server has
 * confirmed it. While the latest is still sending there is none:
 * the message before it is not the one the user means, and an edit would overwrite it.
 */
const latestConfirmedOwnMessage = (
  client: MatrixClient,
  events: MatrixEvent[]
): MatrixEvent | undefined => {
  const latest = [...events].reverse().find((event) => canEditMessageEvent(client, event));
  return latest && isConfirmedMatrixEventId(latest.getId()) ? latest : undefined;
};

/** A scheduled prompt is still a message, but has its own disclosure and author line. */
const isScheduledPrompt = (
  event: MatrixEvent,
  threadId: string | undefined,
  content: Record<string, unknown>,
  sendStatus: EventStatus | null
) => {
  if (
    !threadId ||
    event.getId() === threadId ||
    event.getOriginalContent()[SOURCE_KIND_KEY] !== 'scheduled' ||
    content[SOURCE_KIND_KEY] !== 'scheduled'
  )
    return false;
  const relation = event.getRelation();
  const taskId = content['io.mindroom.scheduled_task_id'];
  return (
    event.getType() === 'm.room.message' &&
    relation?.rel_type === RelationType.Thread &&
    relation.event_id === threadId &&
    content.msgtype === 'm.text' &&
    typeof taskId === 'string' &&
    taskId.trim() !== '' &&
    typeof content.body === 'string' &&
    content.body.trim() !== '' &&
    sendStatus !== EventStatus.NOT_SENT &&
    !PENDING_SEND_STATUSES.has(sendStatus) &&
    !getLongTextMxcUri(content) &&
    !genuineReplyEventId(event) &&
    !readStreamStatus(content) &&
    !getAiRunInfo(content)
  );
};

/**
 * Whether the row quotes what it replies to: a genuine reply (not a thread fallback) to a message
 * that does not show right above it (`previousEventId`, from `foldTimelineRowContexts`). A shelf
 * anchor can stand for multiple runs, so it does not replace a quote of the individual receipt.
 */
const shouldShowReply = (
  row: TimelineMessageRow,
  { workflowRunShelves, pluginGroups }: TimelineMessageData
): string | undefined => {
  const replyEventId = genuineReplyEventId(row.event);
  return replyEventId !== undefined &&
    (replyEventId !== row.previousEventId ||
      workflowRunShelves?.byAnchor.has(replyEventId) ||
      pluginGroups?.byAnchor.has(replyEventId))
    ? replyEventId
    : undefined;
};

/**
 * Pictures and videos sit in a box of at most 400 by 300 pixels (MsgTypeRenderers) and open a
 * viewer on click, so they show whole instead of folding at the text preview height.
 */
const UNFOLDED_MEDIA_MSGTYPES: ReadonlySet<string> = new Set(['m.image', 'm.video']);

/**
 * Whether a room row starts a thread with at least one native reply, for grouping boundaries.
 * The record's count is the loaded replies once all of them are, and before that the larger of
 * the loaded replies and the server's `m.thread` count.
 */
export const hasThreadReplies = (record: ThreadRecord | undefined): boolean =>
  (record?.status.replyCount ?? 0) > 0;

/** The settings each message row reads; the row list re-renders when one changes. */
const useMessageDisplaySettings = () => ({
  dateFormatString: useSettingValue(settingsAtom, 'dateFormatString'),
  hour24Clock: useHour24Clock()[0],
  mediaAutoLoad: useSettingValue(settingsAtom, 'mediaAutoLoad'),
  urlPreview: useSettingValue(settingsAtom, 'urlPreview'),
  encUrlPreview: useSettingValue(settingsAtom, 'encUrlPreview'),
});

type ReactionToggle = (
  targetEvent: MatrixEvent,
  key: string,
  shortcode: string | undefined,
  relations?: Relations,
  resend?: boolean,
  recordUsage?: boolean
) => Promise<boolean>;

/** How long the note that a reaction could not be changed stays under its message. */
const REACTION_FAILURE_MS = 6000;

/**
 * The reaction chips under a message, and a note while a change to the user's own reaction has
 * just failed; renders nothing otherwise.
 */
function TimelineReactions({
  room,
  event,
  relations,
  failed,
  canSendReaction,
  onReactionToggle,
}: {
  room: Room;
  event: MatrixEvent;
  relations: Relations | undefined;
  failed: boolean;
  /** Off for a row read-only here, whose chips (an agent question's answers too) do not react. */
  canSendReaction: boolean;
  onReactionToggle: ComponentProps<typeof Reactions>['onReactionToggle'];
}) {
  const { t } = useTranslation();
  const eventId = event.getId();
  if (!eventId) return null;
  return (
    <>
      {relations && (
        <Reactions
          room={room}
          mEventId={eventId}
          targetEvent={event}
          canSendReaction={canSendReaction}
          relations={relations}
          onReactionToggle={onReactionToggle}
        />
      )}
      {failed && (
        <Text role="alert" size="T200" style={{ color: color.Critical.Main }}>
          {t('mindroomUi.messages.messageReactionActions.reactionFailed')}
        </Text>
      )}
    </>
  );
}

/**
 * Toggles the user's reaction `key` on `targetEventId`, and which message's reaction failed to
 * change last, for a few seconds. A failed change is undone locally by `sendReactionToggle`.
 */
const useReactionToggle = (room: Room, threadId: string | undefined) => {
  const client = useMatrixClient();
  const [failure, setFailure] = useState<{ eventId: string }>();
  useEffect(() => {
    if (!failure) return undefined;
    const timer = setTimeout(() => setFailure(undefined), REACTION_FAILURE_MS);
    return () => clearTimeout(timer);
  }, [failure]);
  const toggle = useCallback<ReactionToggle>(
    (targetEvent, key, shortcode, relations, resend, recordUsage = true) => {
      const targetEventId = targetEvent.getId();
      if (!targetEventId) return Promise.resolve(false);
      // A successful Stop can end the stream before the send resolves.
      const record =
        recordUsage &&
        !resend &&
        !isStopReactionCommand(key, targetEvent) &&
        !questionOptionReactionKeys(targetEvent, client.getUserId() ?? undefined).has(key);
      return sendReactionToggle(client, {
        room,
        threadId,
        targetEventId,
        key,
        shortcode,
        relations,
        resend,
      }).then(
        (result) => {
          if (result === 'added' && record) {
            // Chips can carry free text, so check Unicode keys against the emoji data.
            const emojiData = getEmojiData();
            if (key.startsWith('mxc://') || emojiData?.getEmojiByUnicode(key)) {
              void addRecentEmoji(client, key);
            } else if (!emojiData) {
              void loadEmojiData().then(
                (data) => {
                  if (data.getEmojiByUnicode(key)) void addRecentEmoji(client, key);
                },
                () => undefined
              );
            }
          }
          return true;
        },
        () => {
          setFailure({ eventId: targetEventId });
          return false;
        }
      );
    },
    [client, room, threadId]
  );
  return { toggle, failedEventId: failure?.eventId };
};

/** What the user may do with the room's events, for the actions of a message row. */
const useMessagePermissions = (room: Room, userId: string | null) => {
  const creators = useRoomCreators(room);
  const levels = usePowerLevelsContext();
  const permissions = useRoomPermissions(creators, levels);
  if (!userId) return { canPinEvent: false, canSendRedaction: false, canRedactOthers: false };
  return {
    canPinEvent: canPinRoomEvents(creators, levels, userId),
    // A redaction needs permission to send `m.room.redaction`; redacting someone else's event also
    // needs the room's `redact` level (Matrix specification, redaction authorization rules).
    canSendRedaction: permissions.event(MessageEvent.RoomRedaction, userId),
    canRedactOthers: permissions.action('redact', userId),
  };
};

/**
 * Rows that arrived live open once, however long, and fold like history afterwards. Marking
 * repaints the rows; consuming does not, so the open row keeps its paint until the next one.
 */
const useLiveExpansion = () => {
  const idsRef = useRef(new Set<string>());
  const [revision, repaint] = useReducer((value: number) => value + 1, 0);
  const mark = useCallback((eventId: string) => {
    if (idsRef.current.has(eventId)) return;
    idsRef.current.add(eventId);
    repaint();
  }, []);
  const consume = useCallback((eventId: string) => {
    idsRef.current.delete(eventId);
  }, []);
  const has = useCallback((eventId: string) => idsRef.current.has(eventId), []);
  return { ids: idsRef.current, mark, consume, has, revision };
};

/** Persistent message expansion choices and live-arrival auto-expand state. */
export const useTimelineExpansionState = () => {
  const liveExpansion = useLiveExpansion();
  const manualExpansionState = useRef(new Map<string, boolean>()).current;
  return { liveExpansion, manualExpansionState };
};

export type TimelineExpansionState = ReturnType<typeof useTimelineExpansionState>;

/** Lines a failed send's Not sent row and reason up with the end of an own bubble. */
const endAligned = { alignItems: 'flex-end' } as const;

/**
 * A run of quiet markers side by side. A skill review shrinks to its basis, its name ending in an
 * ellipsis (its card shows it in full), before the run wraps: two markers share a phone's line,
 * a third goes to the next one.
 */
const quietRunStyle = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'flex-start',
  columnGap: config.space.S400,
  rowGap: config.space.S100,
} as const;
/** The title marker's words are fixed and short: it keeps them whole. */
const fixedQuietRunItemStyle = { flex: 'none' } as const;
/** Room for a skill review's icon and fixed words, with the start of its name. */
const shrinkingQuietRunItemStyle = {
  flex: `1 1 ${toRem(128)}`,
  minWidth: 0,
  maxWidth: 'max-content',
} as const;
/**
 * Quiet markers that never show beside others. A snooze ending's note, cut short, has no card to
 * read; a compaction notice is a seam, a full-width rule across the thread; a model change or
 * trigger wake opens its details under its line.
 */
const OWN_ROW_MARKERS: ReadonlySet<unknown> = new Set([
  SnoozeEndedMarker,
  CompactionNoticeSeam,
  ModelChangeMarker,
  TriggerWakeMarker,
  TodoPokeMarker,
]);
const quietRunItemStyle = (node: ReactNode) =>
  isValidElement(node) && node.type === ThreadSummaryMarker
    ? fixedQuietRunItemStyle
    : shrinkingQuietRunItemStyle;

/**
 * Inside a thread, the thread's title, its applied model changes and the backend's snooze-ended,
 * skill review and compaction notices render as one quiet line, not as an agent's reply: no
 * avatar, name or toolbar. A title shows only where the thread's summary plan marks it and a
 * model change only at its local echo or where its plan pairs the acknowledgement with its command;
 * the others only from a MindRoom agent. A compaction notice started when its event was sent.
 */
const readQuietMarker = (
  eventId: string,
  event: MatrixEvent,
  content: Record<string, unknown>,
  data: QuietMarkerData,
  room: Room,
  viewerId: string | undefined,
  onOpenTitleSettings?: () => void
): ReactNode | null => {
  const modelChange = data.modelChanges.byMarkerId.get(eventId);
  if (modelChange) {
    return <ModelChangeMarker change={modelChange} room={room} ts={event.getTs()} />;
  }
  const summaryInfo = getThreadSummaryInfo(content);
  const plan = summaryInfo && data.threadSummaryTimeline.markersByEventId.get(eventId);
  if (summaryInfo && plan) {
    return (
      <ThreadSummaryMarker
        summaryInfo={summaryInfo}
        plan={plan}
        onOpenSettings={onOpenTitleSettings}
      />
    );
  }
  const sender = event.getSender() ?? undefined;
  if (!isTrustedMindroomAgent(sender, viewerId, room)) return null;
  const senderDisplayName = sender ? room.getMember?.(sender)?.name : undefined;
  return readAgentNoticeMarker(content, event.getTs(), room.roomId, senderDisplayName, sender);
};

/**
 * How the room and thread timelines render one message row: edit state, reply quotes, collapse,
 * approvals, summary markers and failed sends; plus Up-arrow editing of the user's last message.
 */
export const useTimelineMessageFeature = ({
  room,
  forkTargetRoom,
  editor,
  threadId,
  onOpenThread,
  showThreadRepliesInRoom,
  onStartEdit,
  recommendationShortcut = true,
  getReaderScrollWait,
  hideActivity,
  messageLayout,
  messageSpacing,
  expansionState,
}: UseTimelineMessageFeatureOptions) => {
  const client = useMatrixClient();
  const matchMessageLink = useMessageLinkMatcher(registeredPlugins, usePluginClientConfig());
  // Reaction pickers offer the emoji of the room, its spaces and the homeserver's emoji room.
  const imagePackRooms = useImagePackRooms(room.roomId, useAtomValue(roomToParentsAtom));
  const { editingEventId, setEditingEventId, editDraft } = useMessageEditDraft();
  const onEditId = useCallback(
    (eventId: string) => {
      onStartEdit?.();
      setEditingEventId(eventId);
    },
    [onStartEdit, setEditingEventId]
  );
  const internalExpansionState = useTimelineExpansionState();
  const { liveExpansion, manualExpansionState } = expansionState ?? internalExpansionState;
  const {
    mark: markLiveExpansionCandidate,
    consume: consumeLiveExpansion,
    ids: liveExpansionIds,
    revision: liveExpansionRevision,
  } = liveExpansion;
  const renderedEventsRef = useRef<MatrixEvent[]>([]);
  renderedEventsRef.current = [];
  const openRoomSettings = useOpenRoomSettings();
  const openTitleSettings = useCallback(
    () => openRoomSettings(room.roomId, RoomSettingsPage.MindroomPage),
    [openRoomSettings, room.roomId]
  );

  const threadIdRef = useRef(threadId);
  threadIdRef.current = threadId;

  const findLatestEditableEvent = useCallback((): MatrixEvent | undefined => {
    const activeThreadId = threadIdRef.current;
    if (activeThreadId) {
      const thread = room.getThread(activeThreadId);
      // The thread's own live timeline chain, after its root, which may be stored apart from it.
      const events = thread?.liveTimeline
        ? getLinkedTimelines(thread.liveTimeline).flatMap((timeline) => timeline.getEvents())
        : [];
      const root = thread?.rootEvent;
      return latestConfirmedOwnMessage(client, root ? [root, ...events] : events);
    }
    return latestConfirmedOwnMessage(client, room.getLiveTimeline().getEvents());
  }, [client, room]);

  // Up in an empty composer edits the user's latest message, as in most chat clients. The
  // composer is this timeline's own (they share the editor): another view of the room has its own.
  const editLatestOnArrowUp = useCallback(
    (evt: KeyboardEvent) => {
      if (evt.key !== 'ArrowUp') return;
      if (!ReactEditor.isFocused(editor)) return;
      if (!isEmptyEditor(editor)) return;
      const target = findLatestEditableEvent();
      const targetId = target?.getId();
      if (!targetId) return;
      evt.preventDefault();
      onEditId(targetId);
    },
    [editor, findLatestEditableEvent, onEditId]
  );
  useKeyDown(window, editLatestOnArrowUp);

  const rowBucketsRef = useRef<RowEventBuckets>(undefined);
  const { decryptions, deferUntilDecrypted, captureRowEvents } = useDecryptionRepaint(
    renderedEventsRef,
    client,
    rowBucketsRef
  );

  const userId = client.getUserId();
  const { canPinEvent, canSendRedaction, canRedactOthers } = useMessagePermissions(room, userId);

  const { toggle: toggleReaction, failedEventId: reactionFailedEventId } = useReactionToggle(
    room,
    threadId
  );
  const { dateFormatString, hour24Clock, mediaAutoLoad, urlPreview, encUrlPreview } =
    useMessageDisplaySettings();
  const getRoomRenderers = useRoomMessageRenderers({
    client,
    roomId: room.roomId,
    mediaAutoLoad,
    urlPreview,
    encUrlPreview,
  });

  const view = useConversationDraftView();
  const setReplyDraft = useSetAtom(composerReplyDraftAtom(room.roomId, view));
  const { navigateRoom, navigateRoomThread } = useRoomNavigate();
  const openThread = useCallback(
    (rootId: string) => {
      if (onOpenThread) onOpenThread(rootId);
      else navigateRoomThread(room.roomId, rootId);
    },
    [navigateRoomThread, onOpenThread, room.roomId]
  );
  const startFork = useStartThreadFork(room);
  const forkDestRoom = forkTargetRoom ?? room;
  const [forkToRoomTarget, setForkToRoomTarget] = useState<{
    sourceRoom: Room;
    ref: ThreadForkRef;
  }>();
  // Where agents answer in the room, they answer a fork there too, and it stays empty.
  const forksAnswered = useRoomThreadMode(forkDestRoom.roomId, !!threadId) !== 'room';
  const forksByPoint = useThreadForks(room, threadId);
  const handleReplyClick = useCallback(
    (replyEventId: string, startThread = false) => {
      const reply = buildRoomTimelineReplyDraft(room, replyEventId, startThread);
      if (!reply) return;
      setReplyDraft(reply.draft);
      if (startThread && threadIdRef.current !== reply.threadRootId) {
        openThread(reply.threadRootId);
      }
      // The composer of this timeline, which shares its editor.
      ReactEditor.focus(editor);
    },
    [editor, openThread, room, setReplyDraft]
  );
  // A thread badge under a room row opens its thread.
  const handleOpenThread = useCallback(
    (evt: React.MouseEvent) => {
      const rootId = (evt.currentTarget as HTMLElement).getAttribute('data-thread-root-id');
      if (rootId) openThread(rootId);
    },
    [openThread]
  );
  // Classic view shows thread replies in the room. The quote opens the thread, and a
  // plugin group of replies from the same thread needs it only once.
  const renderThreadRootQuote = useCallback(
    ({ event, eventId, timelineSet }: TimelineMessageRow, data: TimelineMessageData) => {
      const rootId = event.threadRootId;
      if (
        threadId ||
        !showThreadRepliesInRoom ||
        !rootId ||
        rootId === eventId ||
        captionShowsHiddenPaste(data.pasteAttachments, eventId, rootId)
      )
        return undefined;
      return (
        <Reply
          room={room}
          replyEventId={rootId}
          timelineSet={timelineSet}
          onClick={() => openThread(rootId)}
        />
      );
    },
    [openThread, room, showThreadRepliesInRoom, threadId]
  );

  /**
   * The quiet marker line a row renders as (`readQuietMarker`), or null. Reads the content the row
   * shows, edits included, as `renderMessageRow` does.
   */
  // Forked timelines can include messages owned by a different room.
  const trustVersion = useAgentTrustVersion();
  const readRowQuietMarker = useCallback(
    (
      event: MatrixEvent,
      data: QuietMarkerData,
      rowTimelineSet: EventTimelineSet,
      onOpenTitleSettings?: () => void
    ): ReactNode | null => {
      void trustVersion;
      if (!threadId || getTimelineMessageKind(event) !== 'message') return null;
      const eventId = event.getId() ?? '';
      const prefixThreadId = forkPrefixThreadId(event, eventId, data.forkPrefixEventIds);
      const eventRoom = rowEventRoom(client, room, event, prefixThreadId);
      const timelineSet = rowEditTimelineSet(eventRoom, prefixThreadId, rowTimelineSet);
      const editedEvent = getEditedEvent(eventId, event, timelineSet);
      const content = getLatestMessageContent(event, editedEvent) as Record<string, unknown>;
      return readQuietMarker(
        eventId,
        event,
        content,
        data,
        eventRoom,
        userId ?? undefined,
        prefixThreadId !== undefined ? undefined : onOpenTitleSettings
      );
    },
    [client, room, threadId, trustVersion, userId]
  );

  const isScheduledPromptRow = useCallback(
    (event: MatrixEvent, data: TimelineMessageData, rowTimelineSet: EventTimelineSet): boolean => {
      void trustVersion;
      const id = event.getId();
      if (!threadId || !id || event.getOriginalContent()[SOURCE_KIND_KEY] !== 'scheduled')
        return false;
      const prefix = forkPrefixThreadId(event, id, data.forkPrefixEventIds);
      const eventRoom = rowEventRoom(client, room, event, prefix);
      if (!isTrustedMindroomAgent(event.getSender(), userId, eventRoom)) return false;
      const set = rowEditTimelineSet(eventRoom, prefix, rowTimelineSet);
      const edited = getEditedEvent(id, event, set);
      return isScheduledPrompt(
        event,
        prefix ?? threadId,
        getLatestMessageContent(event, edited),
        getSendStateEvent(event, edited).status
      );
    },
    [client, room, threadId, trustVersion, userId]
  );

  // Rows read mutable room state (sender profiles and encryption) on the next viewport render.
  const roomState = room.currentState;
  const roomStateVersion = getRoomStateVersion(roomState);
  const roomStateModifiedAt = roomState?.getLastModifiedTime?.();
  // The SDK loads out-of-band members without advancing the state timestamp.
  const roomMembersReady = roomState?.outOfBandMembersReady?.();

  /** The row of a message, approval, sticker or undecryptable event. */
  const renderMessageRow = useCallback(
    (
      row: TimelineMessageRow,
      data: TimelineMessageData,
      options?: { shelf?: { receipt: ReactNode; showEventId: boolean }; groupTail?: boolean }
    ): ReactNode | null => {
      void trustVersion;
      void liveExpansionRevision;
      void roomMembersReady;
      void roomState;
      void roomStateModifiedAt;
      void roomStateVersion;
      const shelved = options?.shelf;
      const { event, eventId, collapse, highlighted } = row;
      const kind = getTimelineMessageKind(event);
      if (!kind) return null;
      const attachmentSend = data.attachmentSends?.byAnchor.get(eventId);
      const rowEditDraft =
        editingEventId === (attachmentSend?.caption?.getId() ?? eventId) ? editDraft : undefined;
      const historicalActivity =
        !threadId && !rowEditDraft ? data.readHistoricalActivity?.(event) : undefined;

      // A fork shows its parent's messages before its own. They stay the parent's: read-only
      // here, their cards answer in the parent's thread and their reactions are read there.
      const prefixThreadId = forkPrefixThreadId(event, eventId, data.forkPrefixEventIds);
      const rowThreadId = prefixThreadId ?? threadId;
      const readOnly = prefixThreadId !== undefined;
      const eventRoom = rowEventRoom(client, room, event, prefixThreadId);
      const isCrossRoomRow = eventRoom.roomId !== room.roomId;
      const timelineSet = rowEditTimelineSet(eventRoom, prefixThreadId, row.timelineSet);
      const editedEvent = getEditedEvent(eventId, event, timelineSet);
      // A newer edit that could not be decrypted leaves this version shown, with a note; a row
      // that shows no readable version says so itself (P2-e2ee-F004).
      const editNotDecrypted =
        kind === 'message' &&
        (!!editedEvent || !event.isDecryptionFailure?.()) &&
        hasUndecryptedNewerEdit(eventId, event, timelineSet, editedEvent);
      // Multi-message rows track replacements for all members in the anchor's row capture.
      const renderedEvents = options ? undefined : renderedEventsRef.current;
      renderedEvents?.push(...getPendingEdits(eventId, event, timelineSet));
      const content = (
        kind === 'approval'
          ? getToolApprovalRenderContent(event.getOriginalContent(), editedEvent?.getContent())
          : getLatestMessageContent(event, editedEvent)
      ) as Record<string, unknown>;
      const quietMarker =
        threadId && kind === 'message'
          ? readQuietMarker(
              eventId,
              event,
              content,
              data,
              eventRoom,
              userId ?? undefined,
              readOnly ? undefined : openTitleSettings
            )
          : null;
      if (quietMarker) {
        // A model change's line stands for its hidden command too, so it repaints when the
        // command, or an edit of it into another message, decrypts.
        const command = data.modelChanges.byMarkerId.get(eventId)?.command;
        if (command && command !== event) {
          renderedEvents?.push(
            command,
            ...getPendingEdits(command.getId() ?? '', command, timelineSet)
          );
        }
        // The run's later markers fold into this row, beside it, each keeping its own ID. A lone
        // marker keeps the same elements, so one that a new marker joins stays mounted.
        const later = (row.quietRun ?? []).flatMap((marker) => {
          const markerPrefixThreadId = forkPrefixThreadId(
            marker.event,
            marker.eventId,
            data.forkPrefixEventIds
          );
          const markerRoom = rowEventRoom(client, room, marker.event, markerPrefixThreadId);
          renderedEvents?.push(
            marker.event,
            ...getPendingEdits(
              marker.eventId,
              marker.event,
              rowEditTimelineSet(markerRoom, markerPrefixThreadId, marker.timelineSet)
            )
          );
          const node = readRowQuietMarker(
            marker.event,
            data,
            marker.timelineSet,
            markerPrefixThreadId !== undefined ? undefined : openTitleSettings
          );
          return node ? [{ eventId: marker.eventId, node }] : [];
        });
        const markers = [{ eventId, node: quietMarker }, ...later];
        const inRun = markers.length > 1;
        return (
          <MessageAside
            key={eventId}
            data-message-item={row.index}
            messageLayout={messageLayout}
            spaced
          >
            <div
              style={inRun ? quietRunStyle : undefined}
              data-quiet-marker-run={inRun ? 'true' : undefined}
            >
              {markers.map((marker) => (
                <div
                  key={marker.eventId}
                  data-message-id={marker.eventId}
                  data-message-highlight={
                    highlighted && marker.eventId === eventId ? 'true' : undefined
                  }
                  style={inRun ? quietRunItemStyle(marker.node) : undefined}
                >
                  {marker.node}
                </div>
              ))}
            </div>
          </MessageAside>
        );
      }

      const historyRecords =
        data.approvalTimeline.historyByResponseId.get(eventId) ??
        data.approvalTimeline.fallbackGroupsByEventId.get(eventId);
      // Approvals of a reply that is not loaded, such as a background job's, gather at the first
      // of them: its row shows that history, which lists its own receipt, instead of the card too.
      if (kind === 'approval' && historyRecords && historyRecords.length > 0) {
        return (
          <MessageAside
            key={eventId}
            data-message-id={eventId}
            data-message-item={row.index}
            messageLayout={messageLayout}
          >
            <ApprovalHistory records={historyRecords} />
          </MessageAside>
        );
      }
      const sendState = getSendStateEvent(event, editedEvent);
      const failedSend = sendState.status === EventStatus.NOT_SENT;
      const pendingSend = PENDING_SEND_STATUSES.has(sendState.status);
      // Grouped captions show their own actions, including edits of an already sent thread root.
      // The thread footer handles failed root sends; read-only rows offer no actions.
      const showFailedActions =
        failedSend &&
        !readOnly &&
        eventId !== threadId &&
        eventId !== attachmentSend?.caption?.getId();
      // In Bubble layout the reader's own messages, the only ones that fail to send, sit at the end.
      const bubbles = messageLayout === MessageLayout.Bubble;
      const editable = kind === 'message' && !readOnly;
      const msgType = typeof content.msgtype === 'string' ? content.msgtype : '';
      const inlinePastes = data.pasteAttachments?.byCaption.get(eventId);
      inlinePastes?.forEach(({ event: file }) => renderedEvents?.push(file));
      const isAgentReply = isTrustedMindroomAgent(event.getSender(), userId, eventRoom);
      const collapseMode =
        inlinePastes ||
        UNFOLDED_MEDIA_MSGTYPES.has(msgType) ||
        kind === 'sticker' ||
        isPollStartEventType(event.getType())
          ? 'always-expanded'
          : getCollapsibleMessageMode(eventId, content, liveExpansionIds, isAgentReply);
      // A text drawer owns its fold; keep the message fold on its caption, not the whole file.
      const foldCaptionOnly =
        collapseMode !== 'always-expanded' &&
        msgType === 'm.file' &&
        !getLongTextMxcUri(content) &&
        hasTextFilePreview(content);
      const wrapInFold = (children: ComponentProps<typeof CollapsibleMessage>['children']) => (
        <CollapsibleMessage
          expansionKey={eventId}
          collapseMode={collapseMode}
          forceOverflowing={shouldForceCollapsibleMessageOverflow(content)}
          measurementKey={getCollapsibleMessageMeasurementKey(event, collapseMode, editedEvent)}
          onInitialExpandConsumed={() => consumeLiveExpansion(eventId)}
        >
          {children}
        </CollapsibleMessage>
      );
      const cards = data.replyCards?.byReply.get(eventId);
      let replyEventId = kind === 'sticker' ? undefined : shouldShowReply(row, data);
      const replyTargetId =
        threadId && kind !== 'sticker' && !isAgentReply && !replyEventId
          ? genuineReplyEventId(event)
          : undefined;
      // A disclosure does not show the prompt's text. Keep an explicit human reply's context
      // without echoing the reminder as a quote in the agent's automatic answer.
      if (replyTargetId) {
        const target =
          timelineSet.findEventById?.(replyTargetId) ?? eventRoom.findEventById?.(replyTargetId);
        if (target && isScheduledPromptRow(target, data, row.timelineSet))
          replyEventId = replyTargetId;
      }
      const {
        encrypted: eventEncrypted,
        showUrlPreview: eventShowUrlPreview,
        linkifyOpts: rowLinkifyOpts,
        htmlReactParserOptions: rowHtmlReactParserOptions,
        openSenderProfile,
      } = getRoomRenderers(eventRoom);
      // Only split the fold for text with homeserver previews. Agent and summary cards are always
      // expanded; receipts, action notices and lazily hydrated long-text sidecars use the outer fold.
      const foldTextBody =
        eventShowUrlPreview &&
        collapseMode !== 'always-expanded' &&
        kind === 'message' &&
        !getLongTextMxcUri(content) &&
        getTextMessagePreviewUrls(content).some((url) => !matchMessageLink(url));
      const contentProps = {
        mEvent: event,
        eventId,
        // Approval cards send their responses to this room and thread.
        roomId: eventRoom.roomId,
        threadId: rowThreadId ?? event.threadRootId,
        readOnly,
        recommendationShortcut,
        displayName:
          eventRoom.getMember?.(event.getSender() ?? '')?.name ?? event.getSender() ?? '',
        msgType,
        eventType: event.getType(),
        ts: event.getTs(),
        edited: kind !== 'approval' && (!!editedEvent || !!event.replacingEvent()),
        contentRevisionTs: workflowRunCardUpdatedAt(event, editedEvent),
        pendingSend,
        failedSend,
        getContent: (() => content) as <T>() => T,
        mediaAutoLoad: !!mediaAutoLoad,
        autoPreview: Boolean(mediaAutoLoad) && !row.multiAttachmentGroup,
        wrapFileCaption: foldCaptionOnly ? wrapInFold : undefined,
        wrapTextBody: foldTextBody ? wrapInFold : undefined,
        urlPreview: !!eventShowUrlPreview,
        htmlReactParserOptions: rowHtmlReactParserOptions,
        linkifyOpts: rowLinkifyOpts,
      };
      const Content = isAgentReply ? LiveReplyMessageContent : RenderMessageContent;
      const attachmentContent =
        attachmentSend &&
        renderAttachmentSendContent({
          group: attachmentSend,
          room: eventRoom,
          timelineSet,
          openThreadId: threadId,
          template: contentProps,
          CaptionContent: Content,
          pasteAttachments: data.pasteAttachments,
          renderedEvents,
          editDraft: rowEditDraft,
          liveExpansionIds,
          consumeLiveExpansion,
          isAgentReply,
        });
      const renderContent = (hydrateLongText: boolean) => (
        <PasteAttachmentsContext
          value={
            inlinePastes &&
            data.pasteAttachments && {
              pastes: inlinePastes,
              autoPreview: !!mediaAutoLoad,
              hiddenEventIds: data.pasteAttachments.hiddenEventIds,
            }
          }
        >
          <Content
            {...contentProps}
            {...(isAgentReply &&
              kind === 'message' &&
              showThreadRepliesInRoom &&
              !threadId && {
                getReaderScrollWait,
                editedEvent,
              })}
            hydrateLongText={hydrateLongText}
          />
        </PasteAttachmentsContext>
      );
      // A voice message's echo shows under it, as its latest version says.
      const voiceEcho = data.voiceTranscripts.byVoiceId.get(eventId);
      const voiceEchoId = voiceEcho?.getId() ?? '';
      if (voiceEcho) {
        renderedEvents?.push(voiceEcho, ...getPendingEdits(voiceEchoId, voiceEcho, timelineSet));
      }
      const voiceTranscript = voiceEcho ? (
        <VoiceTranscript
          content={getLatestMessageContent(
            voiceEcho,
            getEditedEvent(voiceEchoId, voiceEcho, timelineSet)
          )}
          senderName={
            eventRoom.getMember?.(voiceEcho.getSender() ?? '')?.name ?? voiceEcho.getSender() ?? ''
          }
          renderBody={({ body, customBody }) => (
            <RenderBody
              body={body}
              customBody={customBody}
              linkifyOpts={rowLinkifyOpts}
              htmlReactParserOptions={rowHtmlReactParserOptions}
            />
          )}
        />
      ) : data.voiceTranscripts.pendingVoiceIds.has(eventId) ? (
        <VoiceTranscriptPending />
      ) : null;
      cards?.forEach((card) => 'canvas' in card && renderedEvents?.push(card.canvas.event));
      const relations = getEventReactions(timelineSet, eventId);
      const canDelete =
        !readOnly &&
        canSendRedaction &&
        !event.isRedacted() &&
        (event.getSender() === userId || canRedactOthers);
      const canSendReaction = !readOnly && kind !== 'sticker';
      // Inside a thread a message can start a fork, also one from a parent shown in a fork: that
      // forks its own thread. Never downgrade an encrypted source into an unencrypted destination.
      const canForkIntoDestRoom =
        eventRoom.roomId === forkDestRoom.roomId ||
        !eventEncrypted ||
        !!forkDestRoom.hasEncryptionStateEvent?.();
      // Related files only change display. Extend a native send's cutoff within the thread only.
      const forkPoint =
        threadId && attachmentSend && attachmentSend.anchor !== attachmentSend.caption
          ? attachmentSend.members.reduce(
              (last, member) =>
                eventBelongsToThread(member, threadId) &&
                compareThreadRenderOrder(last, member, threadId) < 0
                  ? member
                  : last,
              event
            )
          : event;
      const messageForkTarget = threadId ? forkTargetFor(forkPoint, room.roomId) : undefined;
      const forkTarget =
        messageForkTarget && forksAnswered && canForkIntoDestRoom ? messageForkTarget : undefined;
      // The forks made at this message, under it in the thread they were forked from: not on the
      // parent's rows shown in a fork, where they would repeat the chip the parent's own view shows.
      const forks = readOnly ? undefined : forksByPoint.get(eventId);
      // Keep the native thread reachable when unread, even if the only replies are folded parts.
      // An unfolded send keeps its native thread link; Classic already shows the replies.
      const threadRecord = data.threadRecordMap.get(eventId);
      const sourceIsThreadRoot =
        rowThreadId !== undefined
          ? rowThreadId === eventId
          : threadRecord?.status.isKnownThreadRoot === true && hasThreadReplies(threadRecord);
      const showThreadBadge =
        threadRecord &&
        threadRecord.status.replyCount > 0 &&
        (!attachmentSend ||
          threadRecord.status.isUnread ||
          displayThreadReplyCount(threadRecord) > 0);
      const threadBadge =
        threadId || showThreadRepliesInRoom || !showThreadBadge
          ? null
          : renderThreadBadge({
              eventId,
              event,
              threadRecordMap: data.threadRecordMap,
              room,
              onClick: handleOpenThread,
              includeRecentSummaryData: true,
            });

      const replyTiming =
        kind === 'message' && isAgentReply
          ? getReplyTiming(event.getTs(), content, editedEvent)
          : undefined;
      const message = (hidden = false) => (
        <React.Fragment key={eventId}>
          <Message
            data-message-id={!hidden && (!shelved || shelved.showEventId) ? eventId : undefined}
            data-message-item={hidden || shelved || options?.groupTail ? undefined : row.index}
            room={eventRoom}
            mEvent={event}
            collapse={collapse}
            historicalActivity={historicalActivity}
            embedded={Boolean(shelved)}
            highlight={highlighted}
            editDraft={editable ? rowEditDraft : undefined}
            inlineCaption={attachmentContent?.caption}
            firstAttachmentName={attachmentContent?.firstAttachmentName}
            midTurnStatusEventIds={attachmentSend?.members.map((member) => member.getId()!)}
            onEditId={editable ? onEditId : undefined}
            canDelete={canDelete}
            canSendReaction={canSendReaction}
            canPinEvent={!readOnly && canPinEvent}
            imagePackRooms={imagePackRooms}
            relations={relations}
            reply={
              replyEventId ? (
                <Reply
                  room={eventRoom}
                  replyEventId={replyEventId}
                  threadRootId={event.threadRootId}
                  timelineSet={timelineSet}
                  data-event-id={replyEventId}
                  onClick={
                    isCrossRoomRow && !data.forkPrefixEventIds?.has(replyEventId)
                      ? () => {
                          const target = getRoomEventThreadOpenTarget({
                            eventId: replyEventId,
                            room: eventRoom,
                            linkedTimelines: timelineSet.getTimelines?.(),
                          });
                          if (target) {
                            navigateRoomThread(eventRoom.roomId, target.threadId, target.eventId, {
                              preserveOverviewOrigin: true,
                            });
                            return;
                          }
                          navigateRoom(eventRoom.roomId, replyEventId, {
                            preserveOverviewOrigin: true,
                          });
                        }
                      : data.handleOpenReply
                  }
                />
              ) : (
                renderThreadRootQuote(row, data)
              )
            }
            reactions={
              kind !== 'sticker' ? (
                <>
                  <TimelineReactions
                    room={eventRoom}
                    event={event}
                    relations={relations}
                    failed={reactionFailedEventId === eventId}
                    canSendReaction={canSendReaction}
                    onReactionToggle={(_eventId, key, shortcode, annotations, resend) =>
                      toggleReaction(event, key, shortcode, annotations, resend)
                    }
                  />
                  {forks && <ThreadForksChip room={room} forks={forks} />}
                  {threadBadge}
                </>
              ) : undefined
            }
            resolvedMessageContent={content}
            replyTiming={replyTiming}
            messageLayout={messageLayout}
            messageSpacing={messageSpacing}
            onReplyClick={readOnly ? undefined : handleReplyClick}
            canReplyInThread={!threadId}
            sourceIsThreadRoot={sourceIsThreadRoot}
            onOpenInOriginalThread={
              prefixThreadId
                ? () =>
                    navigateRoomThread(eventRoom.roomId, prefixThreadId, eventId, {
                      preserveOverviewOrigin: true,
                    })
                : undefined
            }
            onForkClick={
              forkTarget
                ? () =>
                    forkTargetRoom
                      ? startFork(forkTarget, forkTargetRoom.roomId)
                      : startFork(forkTarget)
                : undefined
            }
            onForkToRoomClick={
              messageForkTarget
                ? () => setForkToRoomTarget({ sourceRoom: eventRoom, ref: messageForkTarget })
                : undefined
            }
            onUserClick={openSenderProfile}
            onUsernameClick={openSenderProfile}
            onReactionToggle={
              readOnly
                ? undefined
                : (key, shortcode, recordUsage) =>
                    void toggleReaction(event, key, shortcode, relations, false, recordUsage)
            }
            hideReadReceipts={hideActivity}
            hour24Clock={hour24Clock}
            dateFormatString={dateFormatString}
          >
            <div
              // Foldable text can shrink to its content; attachment groups need room to stretch.
              data-message-fold={
                !attachmentContent &&
                collapseMode !== 'always-expanded' &&
                TEXT_MSGTYPES.has(msgType)
                  ? 'text'
                  : 'block'
              }
            >
              {attachmentContent?.node ??
                (shelved
                  ? shelved.receipt
                  : foldCaptionOnly || foldTextBody || inlinePastes
                    ? renderContent(true)
                    : wrapInFold(({ loadFullContent }) => renderContent(loadFullContent)))}
              {voiceTranscript}
              {cards && <ReplyCards cards={cards} />}
              {isAgentReply &&
                kind === 'message' &&
                !editNotDecrypted &&
                shouldShowSteeredSeam(content) && <SteeredSeam readOnly={readOnly} />}
              {!attachmentSend && editNotDecrypted && (
                <div>
                  <MessageEditNotDecryptedContent />
                </div>
              )}
            </div>
          </Message>
          {historyRecords && historyRecords.length > 0 && (
            <MessageAside messageLayout={messageLayout}>
              <ApprovalHistory records={historyRecords} />
            </MessageAside>
          )}
          {showFailedActions && (
            // Lined up with the message body it belongs to; under an own bubble, with its end.
            <MessageAside end={bubbles} messageLayout={messageLayout}>
              <FailedSendActions
                room={room}
                event={sendState}
                style={bubbles ? endAligned : undefined}
              />
            </MessageAside>
          )}
        </React.Fragment>
      );
      const hint = 'io.mindroom.start_collapsed';
      const liveDisclosure = content[hint] === true && readReplyPhase(content) === 'live';
      if (
        !options &&
        !historicalActivity &&
        contentProps.eventType === 'm.room.message' &&
        isAgentReply
      ) {
        const scheduled = isScheduledPrompt(event, rowThreadId, content, sendState.status);
        // The writer removes the live hint on settlement; keep the original message mounted.
        if (scheduled || liveDisclosure || event.getOriginalContent()[hint] === true) {
          return (
            <CollapsedTurn
              key={`${eventRoom.roomId}:${eventId}`}
              roomId={eventRoom.roomId}
              eventId={eventId}
              rowIndex={row.index}
              displayName={contentProps.displayName}
              timing={replyTiming}
              toolCount={liveDisclosure ? getAiRunInfo(content)?.toolCount : undefined}
              scheduled={scheduled ? { ts: contentProps.ts, hour24Clock, highlighted } : undefined}
              disclose={scheduled || liveDisclosure}
            >
              {message}
            </CollapsedTurn>
          );
        }
      }
      return message();
    },
    [
      canPinEvent,
      canRedactOthers,
      canSendRedaction,
      consumeLiveExpansion,
      dateFormatString,
      editDraft,
      editingEventId,
      forkDestRoom,
      forkTargetRoom,
      forksAnswered,
      forksByPoint,
      getReaderScrollWait,
      getRoomRenderers,
      handleOpenThread,
      handleReplyClick,
      hideActivity,
      hour24Clock,
      imagePackRooms,
      isScheduledPromptRow,
      liveExpansionIds,
      liveExpansionRevision,
      matchMessageLink,
      mediaAutoLoad,
      messageLayout,
      messageSpacing,
      navigateRoom,
      navigateRoomThread,
      onEditId,
      openTitleSettings,
      reactionFailedEventId,
      readRowQuietMarker,
      recommendationShortcut,
      renderThreadRootQuote,
      room,
      roomMembersReady,
      roomState,
      roomStateModifiedAt,
      roomStateVersion,
      client,
      showThreadRepliesInRoom,
      startFork,
      threadId,
      toggleReaction,
      trustVersion,
      userId,
    ]
  );

  const renderEvent = useCallback(
    (row: TimelineMessageRow, data: TimelineMessageData): ReactNode | null => {
      void decryptions;
      const { event, eventId, highlighted } = row;
      if (event.getStateKey?.() !== undefined) {
        if (!NOTICE_STATE_EVENT_TYPES.has(event.getType())) return null;
        return (
          <Event
            key={eventId}
            data-message-id={eventId}
            data-message-item={row.index}
            room={room}
            mEvent={event}
            highlight={highlighted}
            messageSpacing={messageSpacing}
          />
        );
      }
      if (deferUntilDecrypted(event)) return null;
      const shelf = data.workflowRunShelves?.byAnchor.get(eventId);
      if (shelf)
        return renderWorkflowRunShelfRow({
          row,
          group: shelf,
          room,
          messageLayout,
          threadId,
          forkPrefixEventIds: data.forkPrefixEventIds,
          renderedEvents: renderedEventsRef.current,
          renderMember: (memberRow, receipt, visible) =>
            renderMessageRow(memberRow, data, { shelf: { receipt, showEventId: visible } }),
        });
      const group = data.pluginGroups?.byAnchor.get(eventId);
      if (group) {
        const prefix = forkPrefixThreadId(event, eventId, data.forkPrefixEventIds);
        const eventRoom = rowEventRoom(client, room, event, prefix);
        const { openSenderProfile } = getRoomRenderers(eventRoom);
        return renderPluginMessageGroupRow({
          row,
          group,
          readOnly: !!prefix,
          chrome: {
            room: eventRoom,
            messageLayout,
            messageSpacing,
            hour24Clock,
            dateFormatString,
            onUserClick: openSenderProfile,
            onUsernameClick: openSenderProfile,
            reply: renderThreadRootQuote(row, data),
          },
          renderedEvents: renderedEventsRef.current,
          renderMember: (memberRow, groupTail) => renderMessageRow(memberRow, data, { groupTail }),
        });
      }
      renderedEventsRef.current?.push(event);
      return renderMessageRow(row, data);
    },
    [
      client,
      dateFormatString,
      deferUntilDecrypted,
      decryptions,
      getRoomRenderers,
      hour24Clock,
      messageLayout,
      messageSpacing,
      renderMessageRow,
      renderThreadRootQuote,
      room,
      threadId,
    ]
  );

  /**
   * Whether a row renders as a quiet marker line (`readQuietMarker`), for the reply quotes of the
   * rows below it (timelineRowFold). Reads the content the row shows, edits included, as
   * `renderMessageRow` does.
   */
  const isQuietMarkerRow = useCallback(
    (event: MatrixEvent, data: QuietMarkerData, rowTimelineSet: EventTimelineSet): boolean =>
      readRowQuietMarker(event, data, rowTimelineSet) !== null,
    [readRowQuietMarker]
  );

  /**
   * Of the quiet marker rows, those that show beside the markers around them (timelineRowFold).
   * A snooze ending and a compaction notice keep their own row (`OWN_ROW_MARKERS`).
   */
  const joinsQuietMarkerRun = useCallback(
    (event: MatrixEvent, data: QuietMarkerData, rowTimelineSet: EventTimelineSet): boolean => {
      const node = readRowQuietMarker(event, data, rowTimelineSet);
      return node !== null && !(isValidElement(node) && OWN_ROW_MARKERS.has(node.type));
    },
    [readRowQuietMarker]
  );

  const wrapExpansion = useCallback(
    (node: ReactNode) => (
      <ManualExpansionStateContext value={manualExpansionState}>{node}</ManualExpansionStateContext>
    ),
    [manualExpansionState]
  );

  const forkToRoomDialog = forkToRoomTarget ? (
    <ForkToRoomDialog
      sourceRoom={forkToRoomTarget.sourceRoom}
      onSelect={(targetRoomId) => {
        const { ref } = forkToRoomTarget;
        setForkToRoomTarget(undefined);
        startFork(ref, targetRoomId);
      }}
      onClose={() => setForkToRoomTarget(undefined)}
    />
  ) : null;

  return {
    renderEvent,
    showUrlPreview: getRoomRenderers(room).showUrlPreview,
    matchMessageLink,
    captureRowEvents,
    rowRepaintRevision: `${decryptions}:${trustVersion}`,
    isQuietMarkerRow,
    isScheduledPromptRow,
    joinsQuietMarkerRun,
    forksByPoint,
    forkToRoomDialog,
    wrapExpansion,
    markLiveExpansionCandidate,
    isLiveExpansionCandidate: liveExpansion.has,
    editingEventId,
    manualExpansionState: manualExpansionState as ReadonlyMap<string, boolean>,
  };
};
