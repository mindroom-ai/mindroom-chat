import { MatrixEvent, NotificationCountType, Room } from 'matrix-js-sdk';
import type { Thread } from 'matrix-js-sdk/lib/models/thread';
import { canSubmitApprovalDecision } from '../../approvals/approvalActions';
import { hasLoadedFirstThreadPage } from '../../event-store/sdk/threadBootstrapSdk';
import { exactThreadReceiptState, isAfterThreadReceipt } from '../../matrix/receiptReadTs';
import { getThreadReadState } from '../../event-store/threads/roomThreadList';
import {
  resolveThreadPreview,
  type ThreadPreviewLocalization,
} from '../../event-store/threads/threadMessagePreview';
import {
  getBundledThreadPreviews,
  type ThreadBundleEvidence,
} from '../../event-store/threads/threadBundledPreviews';
import {
  collectThreadReceiptEvents,
  getFinishingEdit,
  getThreadReplyActivityTs,
} from '../../event-store/threads/streamFinish';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { getSyncedEdit } from '../../matrix/client/syncedEdits';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getThreadRootCandidate } from '../../event-store/threads/threadUtils';
import { isMainTimelineMessageUnread } from '../../matrix/mainTimelineRead';
import {
  getAiRunInfo,
  isAiRunStreaming,
  readOwnStreamStatus,
  readStreamStatus,
} from '../../matrix/protocol/aiRun';
import { STREAM_STATUS_TS_KEY } from '../../matrix/protocol/editMetadata';
import { isCallRowEvent } from '../../matrix/protocol/callRow';
import { hasLongTextMetadata } from '../../matrix/protocol/longText';
import { ORIGINAL_SENDER_KEY } from '../../matrix/protocol/originalSender';
import {
  readInteractiveQuestion,
  readInteractiveSourceEventId,
  readRoomQuestionAnswer,
  type InteractiveQuestion,
} from '../../matrix/protocol/interactiveQuestion';
import { isThinkingPlaceholderBody } from '../../matrix/protocol/thinkingPlaceholder';
import { readTriggerHealth } from '../../matrix/protocol/triggerHealth';
import {
  collectThreadApprovals,
  isPendingApproval,
  type ThreadApprovalRecord,
} from '../../matrix/protocol/threadApprovalModel';
import { isSilentScheduledEvent } from '../../matrix/protocol/silentScheduleRun';
import { isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import {
  isToolApprovalEvent,
  parseToolApprovalExpiryTimestamp,
} from '../../matrix/protocol/toolApproval';
import {
  mentionsViewer,
  resolveThreadRevision,
  type ThreadRevision,
} from '../../event-store/threads/threadRevision';
import { resolveThreadRootRevision } from '../../event-store/threads/threadRecord';
import type { PluginEvent } from '../../plugins/messageRenderers';
import type { CrossRoomThreadIndexEntry } from './crossRoomThreadIndex';

export type ThreadPreview =
  | { kind: 'text'; text: string; localization?: ThreadPreviewLocalization }
  | { kind: 'voice' | 'image' | 'video' | 'file' };
export type ThreadReply = {
  eventId: string;
  editId?: string;
  senderId: string;
  ts: number;
  preview: ThreadPreview;
  /** The reply as the timeline gives it to a plugin's message renderer, while one has a preview. */
  event?: PluginEvent;
};
export type ThreadQuestion = InteractiveQuestion & { eventId: string; senderId: string };
export type ThreadOutcome = {
  kind: 'finished' | 'stopped';
  senderId: string;
  ts: number;
  durationMs: number;
  toolCount?: number;
};
/** What a thread has for the person: what waits for them, what is new, how its last run ended. */
export type ThreadSignals = {
  pendingApproval?: ThreadApprovalRecord;
  /** For stale cleanup even when someone else must decide. */
  hasPendingApproval?: boolean;
  pendingQuestion?: ThreadQuestion;
  /** For stale cleanup even if Activity no longer shows the question or it asks someone else. */
  hasUnansweredQuestion?: boolean;
  mentionedMe: boolean;
  /** Who sent the newest unread reply that names the person. */
  mentionedBy?: string;
  newCount: number;
  /** The senders of the new replies, newest first. */
  newSenderIds: string[];
  lastReply?: ThreadReply;
  /** Newest counted reply from a sender other than the reader. */
  lastOtherReply?: ThreadReply;
  outcome?: ThreadOutcome;
  /** An agent started it and no person has written in it: a scheduled run, a hook. */
  automation: boolean;
  /** When what it waits on lapses with no event: the approval expires, the question ages out. */
  waitsUntil?: number;
  /** When the newest of what it counts came: a message, by its newest edit, or the approval. */
  newsTs?: number;
  /** The same for messages from others only (not the reader), or the approval. */
  otherNewsTs?: number;
  /** The same for messages from other people only: not agents, not the reader. */
  personNewsTs?: number;
};

/** The maximum number of replies contributing to Activity signals. */
export const SIGNAL_EVENT_LIMIT = 40;
/** A reply whose last edit came this long after it tells that its run finished. */
export const FINISHED_AFTER_MS = 60_000;

const PREVIEW_LENGTH = 240;
/** How long an agent's question waits for an answer before it stops asking. */
export const QUESTION_WAITS_MS = 7 * 24 * 60 * 60 * 1000;
const STOPPED_STATUSES = new Set(['cancelled', 'error', 'interrupted', 'failed', 'stopped']);
const FINISHED_STATUSES = new Set(['completed', 'complete', 'done', 'cached']);

/** An event of the thread itself: not an edit, a reaction or a redaction of another event. */
const isFirstOrder = (event: MatrixEvent): boolean => {
  if (event.getType() === 'm.reaction' || event.isRedaction()) return false;
  const relation: string | undefined = event.getRelation()?.rel_type;
  return !relation || relation === 'm.thread';
};

/** What a message says now: its newest readable edit by its sender, else itself. */
type Shown = {
  event: MatrixEvent;
  content: Record<string, unknown>;
  edit?: MatrixEvent;
  editTs?: number;
  streaming?: boolean;
  finish?: MatrixEvent;
  activityTs: number;
};

const shownOf = (room: Room, event: MatrixEvent, thread: Thread | null | undefined): Shown => {
  const revision = resolveThreadRevision(
    room,
    event.getId()!,
    [event],
    undefined,
    thread?.timelineSet
  );
  const edit = revision?.shown;
  const content = revision?.content ?? {};
  const finish = getFinishingEdit(event, thread ?? undefined);
  const activityTs = getThreadReplyActivityTs(event, finish);
  if (!edit) return { event, content, activityTs, finish };
  return {
    event,
    content,
    activityTs,
    finish,
    edit,
    editTs: edit.getTs(),
    streaming: isAiRunStreaming(edit.getContent()),
  };
};

const newestReply = (replies: Shown[]): Shown | undefined =>
  replies.reduce<Shown | undefined>(
    (newest, reply) => (!newest || reply.activityTs >= newest.activityTs ? reply : newest),
    undefined
  );

/** A thread's message as the timeline gives it to a plugin's message renderer: its newest edit. */
const threadMessagePluginEvent = (
  roomId: string,
  event: MatrixEvent,
  content: Readonly<Record<string, unknown>>
): PluginEvent => ({
  eventId: event.getId(),
  roomId,
  type: event.getType(),
  sender: event.getSender() ?? '',
  content,
});

/** A visit-only override. A saved winner has no event: do not fall back to older live content. */
export type LocalThreadSignalEvents = {
  root?: Pick<ThreadRevision, 'source' | 'event' | 'content'>;
  reply?: MatrixEvent;
  replySource?: ThreadRevision['source'];
  waiting?: MatrixEvent[];
  threadBundle?: ThreadBundleEvidence;
};

export const threadRootForDisplay = (
  room: Room,
  id: string,
  selected?: LocalThreadSignalEvents['root']
) => {
  if (!selected) return resolveThreadRootRevision(room, id);
  const { event, source } = selected;
  if (
    !event ||
    event.isRedacted() ||
    (!event.isEncrypted() && room.hasEncryptionStateEvent()) ||
    isKnownRedactedEventId(room, id) ||
    (source.edit && isKnownRedactedEventId(room, source.edit.eventId))
  )
    return undefined;
  return selected;
};

/**
 * The root of a thread without an AI title as a plugin's message renderer sees it, for a title
 * from the plugin (`useMessagePreview`). Undefined with an AI title or while the root is not loaded.
 */
export const threadRootPluginEvent = (
  room: Room | null,
  entry: Pick<CrossRoomThreadIndexEntry, 'threadRecord' | 'threadRootId'>,
  root?: LocalThreadSignalEvents['root'] | null
): PluginEvent | undefined => {
  // The index's `summaryText` falls back to the root's text; the AI title is the presentation's.
  const { summaryText, rootSource, captionSource } = entry.threadRecord.presentation;
  if (!room || summaryText !== undefined || captionSource?.text) {
    return undefined;
  }
  const selected = root === undefined ? threadRootForDisplay(room, entry.threadRootId) : root;
  return selected?.event && selected.source.edit?.eventId === rootSource?.edit?.eventId
    ? threadMessagePluginEvent(room.roomId, selected.event, selected.content ?? {})
    : undefined;
};

const countsAsNews = (
  { event, content }: Shown,
  isAgent: (senderId: string | undefined) => boolean
): boolean => {
  if (event.getType() !== 'm.room.message' || isToolApprovalEvent(event) || !isFirstOrder(event))
    return false;
  if (event.isRedacted() || event.isDecryptionFailure()) return false;
  if (content.msgtype === 'm.notice') {
    return isAgent(event.getSender()) && readTriggerHealth(content)?.status === 'failed';
  }
  return (
    !isThreadSummaryEvent(event) && !isCallRowEvent(event) && !isThinkingPlaceholderBody(content)
  );
};

const previewOf = (content: Record<string, unknown>): ThreadPreview => {
  switch (content.msgtype) {
    case 'm.audio':
      return content['org.matrix.msc3245.voice'] !== undefined
        ? { kind: 'voice' }
        : { kind: 'file' };
    case 'm.image':
      return { kind: 'image' };
    case 'm.video':
      return { kind: 'video' };
    case 'm.file':
      if (!hasLongTextMetadata(content)) return { kind: 'file' };
      break;
    default:
      break;
  }
  // As the rest of the app previews it: tool calls counted, Markdown and reply quotes dropped.
  const { text = '', localization } = resolveThreadPreview(content);
  return {
    kind: 'text',
    text: text.slice(0, PREVIEW_LENGTH),
    ...(localization ? { localization } : {}),
  };
};

const toReply = (roomId: string, { event, content, edit }: Shown): ThreadReply => {
  const pluginEvent = threadMessagePluginEvent(roomId, event, content);
  return {
    eventId: pluginEvent.eventId ?? '',
    editId: edit?.getId(),
    senderId: pluginEvent.sender,
    ts: event.getTs(),
    preview: previewOf(content),
    // Return a fresh copy without retaining the SDK event.
    get event(): PluginEvent {
      return { ...pluginEvent };
    },
  };
};

/** The loaded thread events (including edits) and its own replies, including the server's summary. */
const threadEvents = (room: Room, rootId: string, local?: LocalThreadSignalEvents) => {
  const thread = room.getThread(rootId);
  const selected = local?.threadBundle;
  const loaded = thread?.events ?? [];
  const all = [...loaded];
  const permitted = (event?: MatrixEvent) =>
    !event || event.isEncrypted() || !room.hasEncryptionStateEvent() ? event : undefined;
  const rootRevision = threadRootForDisplay(room, rootId, local?.root);
  const root = rootRevision?.event;
  // The wire sender still identifies an automation while the root awaits its key.
  const liveRoot = !root && getThreadRootCandidate(room, rootId, thread);
  const rootSender =
    root?.getSender() ??
    (liveRoot && isUnreadableYet(liveRoot) && !isKnownRedactedEventId(room, rootId)
      ? liveRoot.getSender()
      : undefined);
  const bundled = getBundledThreadPreviews(room, root, selected).reply;
  let detached: MatrixEvent | undefined;
  const summary = selected ? selected.sdkReply : thread?.replyToEvent;
  const reply = permitted(local?.reply);
  for (const event of [summary, bundled, ...(local?.waiting ?? []).map(permitted), reply]) {
    const id = event?.getId();
    if (!event || !id || event.threadRootId !== rootId) continue;
    const at = all.findIndex((candidate) => candidate.getId() === id);
    // Once opened, a bundle may upgrade a loaded copy but not add missing history.
    if (at === -1 && event === bundled && thread && hasLoadedFirstThreadPage(thread)) continue;
    const live = loaded[at] ?? room.findEventById(id);
    const winner = resolveThreadRevision(room, id, [all[at] ?? live, event])?.event;
    if (!winner) continue;
    const waitingOnly = !local?.reply && at === -1 && local?.waiting?.includes(event);
    if (
      !live &&
      (event === reply ||
        (waitingOnly && event.getType() === 'm.room.message' && !isToolApprovalEvent(event)))
    )
      detached = winner;
    if (at === -1) all.push(winner);
    else all[at] = winner;
  }
  all.sort((a, b) => a.getTs() - b.getTs());
  const replies = all.filter((event) => event.getId() !== rootId && isFirstOrder(event));
  return { thread, all, rootRevision, rootSender, replies, detached };
};

const readQuestion = ({ event, content }: Shown): ThreadQuestion | undefined => {
  const question = readInteractiveQuestion(content, event.getOriginalContent());
  return (
    question && { eventId: event.getId() ?? '', senderId: event.getSender() ?? '', ...question }
  );
};

const questionSourceId = ({ event, content }: Shown): string | undefined =>
  readInteractiveSourceEventId(content, event.getOriginalContent());

const readOutcome = ({ event, content, editTs, finish }: Shown): ThreadOutcome | undefined => {
  const run = getAiRunInfo(content);
  const runStatus = run?.status?.toLowerCase();
  const terminalRunStatus =
    runStatus && (STOPPED_STATUSES.has(runStatus) || FINISHED_STATUSES.has(runStatus))
      ? runStatus
      : undefined;
  // A run status that says the run goes on outweighs a stream status borrowed from an older edit,
  // as of a retry after a finished or stopped run; a stop note's own status still gives an outcome.
  const streamStatus =
    runStatus && !terminalRunStatus ? readOwnStreamStatus(content) : readStreamStatus(content);
  const status = terminalRunStatus ?? streamStatus ?? '';
  const borrowedStreamStatusTs =
    !terminalRunStatus && typeof content[STREAM_STATUS_TS_KEY] === 'number'
      ? content[STREAM_STATUS_TS_KEY]
      : undefined;
  const ts = finish?.getTs() ?? borrowedStreamStatusTs ?? editTs ?? event.getTs();
  const durationMs = ts - event.getTs();
  const base = {
    senderId: event.getSender() ?? '',
    ts,
    durationMs,
    ...(run?.toolCount !== undefined ? { toolCount: run.toolCount } : {}),
  };
  if (STOPPED_STATUSES.has(status)) return { kind: 'stopped', ...base };
  if (FINISHED_STATUSES.has(status) && durationMs >= FINISHED_AFTER_MS) {
    return { kind: 'finished', ...base };
  }
  return undefined;
};

/**
 * Reads one thread's newest messages (`SIGNAL_EVENT_LIMIT`) for what it has for `userId`, each as
 * its newest edit shows it. Only MindRoom agents of the person's own homeserver can ask, need
 * approval or run. The root is never a reply. A resolved thread (`resolvedTs` is set) has no
 * pending question and only keeps approvals asked after the resolve. A conversational message
 * from anyone clears a pending question if it was sent after the question was asked.
 */
export const readThreadSignals = (
  room: Room,
  rootId: string,
  userId: string,
  now = Date.now(),
  resolvedTs?: number,
  local?: LocalThreadSignalEvents & { repliesRead?: boolean },
  sdkHighlightCount?: number
): ThreadSignals => {
  const { thread, all, rootRevision, rootSender, replies, detached } = threadEvents(
    room,
    rootId,
    local
  );
  const root = rootRevision?.event;
  const isAgent = (senderId: string | undefined) => isTrustedMindroomAgent(senderId, userId, room);
  // An agent's relay of someone's message (the router's handoff) echoes words already counted.
  const isRelay = ({ event, content }: Shown) =>
    isAgent(event.getSender()) && typeof content[ORIGINAL_SENDER_KEY] === 'string';
  // The timeline hides silent scheduled wakes, and Mark all as read sends no receipt for one.
  const isNews = (shown: Shown) =>
    countsAsNews(shown, isAgent) && !isRelay(shown) && !isSilentScheduledEvent(shown.event, room);
  const shown = replies.map((event) => shownOf(room, event, thread));
  // An edit named by a receipt can be bundled on any reply, including a correction that does
  // not advance the reply's activity. Resolve it before narrowing the Activity window.
  const receiptEvents = collectThreadReceiptEvents(shown);
  const readState = thread
    ? getThreadReadState(thread, userId, undefined, receiptEvents, local?.reply && detached)
    : detached &&
      exactThreadReceiptState(room, userId, rootId, {
        knownEvents: [detached, ...receiptEvents.values()],
      });
  const recent = shown.slice(-SIGNAL_EVENT_LIMIT);
  const floor = recent[0]?.event.getTs() ?? Infinity;
  const lateFinishes = shown
    .slice(0, shown.length - recent.length)
    .filter((reply) => reply.activityTs > floor && isNews(reply));
  const contenders = [...lateFinishes, ...recent];
  // Preserve chronological order within the bounded window for questions and other row-based
  // signals. Late finishes only compete for a place in the window, ahead of older activity.
  const included = lateFinishes.length
    ? new Set(
        [...contenders].sort((a, b) => a.activityTs - b.activityTs).slice(-SIGNAL_EVENT_LIMIT)
      )
    : undefined;
  const counted = contenders.filter((reply) => (!included || included.has(reply)) && isNews(reply));
  const isUnread = ({ event, finish }: Shown) => {
    // The projection checks new finishes on the preview, not on a waiting-only question.
    const projected = event === detached && (!finish || local?.reply);
    // Without a live thread, receipts can clear checkpoint unread, not reopen a read card.
    if (!thread && local?.repliesRead === true) return false;
    if (projected && readState?.readUpToTs === undefined)
      return local?.repliesRead !== true && event.getSender() !== userId;
    return event.getSender() !== userId && isAfterThreadReceipt(readState, event, finish);
  };
  const unread = counted.filter(isUnread);
  const newest = newestReply(counted);
  const otherCounted = counted.filter(({ event }) => {
    const sender = event.getSender();
    return !!sender && sender !== userId;
  });
  const newestOther = newestReply(otherCounted);
  const answeredByResolve = (askedTs: number | undefined) =>
    resolvedTs !== undefined && (askedTs ?? 0) <= resolvedTs;

  // MindRoom answers a card by editing it, which a thread not opened holds back: the edits the
  // sync brought count too.
  const syncedCardEdits = all.flatMap((event) => {
    const edit = isToolApprovalEvent(event) ? getSyncedEdit(event.getId() ?? '') : undefined;
    return edit && !all.includes(edit) ? [edit] : [];
  });
  const pendingApprovals = collectThreadApprovals(
    [...all, ...syncedCardEdits],
    room.roomId,
    rootId,
    now
  ).filter(
    (record) =>
      isAgent(record.sender) &&
      isPendingApproval(record, now) &&
      !answeredByResolve(all.find((event) => event.getId() === record.eventId)?.getTs())
  );
  const pendingApproval = pendingApprovals.findLast(
    (record) =>
      record.sender !== userId && canSubmitApprovalDecision(record, userId, undefined, now)
  );

  // Trigger failures are news, but do not answer a question or replace a run's outcome.
  const conversation = counted.filter(({ content }) => content.msgtype !== 'm.notice');
  const newestAgentReply = conversation.findLast(({ event }) => {
    const sender = event.getSender();
    return sender !== userId && isAgent(sender);
  });
  const winningRun =
    newestOther?.content.msgtype === 'm.notice'
      ? newestReply(
          conversation.filter(({ event }) => {
            const sender = event.getSender();
            return sender !== userId && isAgent(sender);
          })
        )
      : newestOther && isAgent(newestOther.event.getSender())
        ? newestOther
        : undefined;
  const question = newestAgentReply && readQuestion(newestAgentReply);
  // A streamed reply asks once its last edit adds the question.
  const askedAt = newestAgentReply
    ? (newestAgentReply.editTs ?? newestAgentReply.event.getTs())
    : 0;
  const unansweredQuestion =
    newestAgentReply &&
    question &&
    // Clock skew can timestamp an edit before its original, so skip the question itself.
    !conversation.some(
      ({ event }) => event !== newestAgentReply.event && event.getTs() > askedAt
    ) &&
    // One answer per question: anyone's answer closes it, as the question card shows.
    !readRoomQuestionAnswer(room, question.eventId, question, userId)
      ? question
      : undefined;
  let pendingQuestion = resolvedTs === undefined ? unansweredQuestion : undefined;
  if (pendingQuestion && newestAgentReply) {
    // The message it answers, or the router's relay of it, names whom the agent asks.
    // The first turn of a thread answers its root, which the thread's events need not hold.
    const sourceId = questionSourceId(newestAgentReply);
    const source =
      sourceId === rootId
        ? root
        : (all.find((event) => event.getId() === sourceId) ??
          (local && sourceId ? room.findEventById(sourceId) : undefined));
    const content = sourceId === rootId ? rootRevision?.content : source?.getContent();
    const asker =
      content?.[ORIGINAL_SENDER_KEY] ?? (sourceId === rootId ? rootSender : source?.getSender());
    const askedSomeoneElse = typeof asker === 'string' && asker !== userId && !isAgent(asker);
    if (askedSomeoneElse || now - askedAt >= QUESTION_WAITS_MS) {
      pendingQuestion = undefined;
    }
  }

  // A root that names the user, unread, mentions them too. The root is a main-timeline message:
  // the main timeline's receipts read it, as the room's unread state reads it.
  const mention =
    unread.findLast(({ event, content }) => {
      const source = local?.replySource;
      return source && source.eventId === event.getId()
        ? source.mentionsViewer
        : mentionsViewer(content, userId);
    })?.event ??
    (root &&
    mentionsViewer(rootRevision?.content, userId) &&
    isMainTimelineMessageUnread(room, root, userId)
      ? root
      : undefined);
  const mentionedMe =
    !!mention ||
    (sdkHighlightCount ??
      room.getThreadUnreadNotificationCount(rootId, NotificationCountType.Highlight)) > 0;
  const mentionedBy = mention?.getSender();

  const automation =
    isAgent(rootSender) && !conversation.some(({ event }) => !isAgent(event.getSender()));

  // A summary notice or an edit of an approval card is no news; a new message or card is.
  const approvalTs = pendingApproval
    ? all.find((event) => event.getId() === pendingApproval.eventId)?.getTs()
    : undefined;
  const newsTs = Math.max(
    approvalTs ?? 0,
    ...counted.map(({ event, editTs, finish }) => finish?.getTs() ?? editTs ?? event.getTs())
  );
  const otherNewsTs = Math.max(
    approvalTs ?? 0,
    ...otherCounted.map(({ event, editTs, streaming, finish }) =>
      finish
        ? getThreadReplyActivityTs(event, finish)
        : editTs !== undefined && !streaming
          ? Math.max(event.getTs(), editTs)
          : event.getTs()
    )
  );
  const personNewsTs = Math.max(
    0,
    ...otherCounted
      .filter(({ event }) => !isAgent(event.getSender()))
      .map(({ event, editTs, finish }) => finish?.getTs() ?? editTs ?? event.getTs())
  );
  const lastReply = newest ? toReply(room.roomId, newest) : undefined;
  const lastOtherReply =
    newestOther === newest
      ? lastReply
      : newestOther
        ? toReply(room.roomId, newestOther)
        : undefined;

  // Keep the cached cleanup signal fresh without changing the viewer's waiting deadline.
  const waitingApproval =
    pendingApproval ?? (pendingQuestion ? undefined : pendingApprovals.at(-1));
  const lapses = [
    waitingApproval && parseToolApprovalExpiryTimestamp(waitingApproval.approval.expiresAt),
    pendingQuestion && askedAt + QUESTION_WAITS_MS,
  ].filter((ts): ts is number => typeof ts === 'number');
  return {
    ...(lapses.length > 0 ? { waitsUntil: Math.min(...lapses) } : {}),
    ...(newsTs > 0 ? { newsTs } : {}),
    ...(otherNewsTs > 0 ? { otherNewsTs } : {}),
    ...(personNewsTs > 0 ? { personNewsTs } : {}),
    ...(pendingApproval ? { pendingApproval } : {}),
    hasPendingApproval: pendingApprovals.length > 0,
    ...(pendingQuestion ? { pendingQuestion } : {}),
    ...(unansweredQuestion ? { hasUnansweredQuestion: true } : {}),
    mentionedMe,
    ...(mentionedBy ? { mentionedBy } : {}),
    newCount: unread.length,
    newSenderIds: [...new Set(unread.map(({ event }) => event.getSender() ?? '').reverse())],
    ...(lastReply ? { lastReply } : {}),
    ...(lastOtherReply ? { lastOtherReply } : {}),
    ...(winningRun ? withOutcome(readOutcome(winningRun)) : {}),
    automation,
  };
};

const withOutcome = (outcome: ThreadOutcome | undefined) => (outcome ? { outcome } : {});
