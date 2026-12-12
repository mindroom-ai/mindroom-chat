import type { Room } from 'matrix-js-sdk';
import { compareReplacementRevision, isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getMemberDisplayName } from '../../matrix/room';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getMainTimelineReadTs } from '../../matrix/mainTimelineRead';
import {
  checkpointThreadReadTs,
  contextReceiptReadTs,
  unthreadedReceiptReadTs,
  type RoomReceiptLookup,
} from '../../matrix/receiptReadTs';
import { roomThreadBackgroundJobs } from '../../matrix/protocol/threadBackgroundJobs';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import {
  getThreadSummaryEventInfo,
  pickLatestThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { preferCheckpointEvent, type CheckpointEvents } from './allThreadsCheckpointWindow';
import {
  allThreadsFactReferences,
  type AllThreadsFact,
} from '../../event-store/cache/eventRepository';
import {
  isNestedThreadReplyEvent,
  isZeroReplyStandaloneThreadRootEvent,
} from '../../event-store/threads/compactThreadRootData';
import { getBundledThreadPreviews } from '../../event-store/threads/threadBundledPreviews';
import { threadRecordSearchText } from '../../event-store/threads/threadFreeText';
import { isThreadPinned } from '../../event-store/threads/threadPinning';
import { getThreadResolutionStatus } from '../../event-store/threads/threadRecord';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import { isThreadResolved } from '../../event-store/threads/threadTags';
import {
  getThreadRootCandidate,
  hasLoadedEveryThreadReply,
} from '../../event-store/threads/threadUtils';
import {
  getUnreadThreadReply,
  hasCompleteServerThreadList,
  isServerListedThreadRoot,
} from '../../event-store/threads/roomThreadList';
import {
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  getCrossRoomThreadIndexKey,
  normalizeThreadSearchText,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { getFinishingEdit, getThreadReplyActivityTs } from '../../event-store/threads/streamFinish';
import { withPendingThreadTags } from '../tags/threadTagPending';

export function checkpointFact(
  room: Room,
  entry: CrossRoomThreadIndexEntry,
  indexed: boolean,
  cached?: AllThreadsFact
): AllThreadsFact {
  const id = entry.threadRootId;
  const root = getThreadRootCandidate(room, id);
  const { presentation: p, status } = entry.threadRecord;
  const pointer = {
    id,
    indexed,
    activity: entry.lastActivityTs,
    replyId: p.replySource?.eventId ?? (!p.latestReplyPreviewText ? cached?.replyId : undefined),
    titleId: p.summaryInfo?.eventId,
  };
  if (room.hasEncryptionStateEvent() || root?.isEncrypted() || p.replySource?.encrypted) {
    const senderId = root?.getSender() ?? cached?.senderId;
    const thread = room.getThread(id);
    const unreadReply = thread && getUnreadThreadReply(thread, room.myUserId);
    return {
      ...pointer,
      senderId,
      rootTs: root?.getTs() ?? cached?.rootTs,
      unread: senderId ? entry.isUnread : undefined,
      unreadReplyTs: entry.isUnread
        ? ((unreadReply &&
            getThreadReplyActivityTs(unreadReply, getFinishingEdit(unreadReply, thread))) ??
          cached?.unreadReplyTs)
        : undefined,
    };
  }
  return {
    ...pointer,
    presentation: {
      rootTs: entry.rootTs,
      rootSender: entry.rootSenderId,
      replyCount: status.replyCount,
      messageCount: p.messageCount,
      unread: entry.isUnread,
      involved: entry.isInvolved,
      forUser: entry.isForUser,
      latestTs: p.latestReplyTs,
      latestSender: p.lastSenderId,
      people: p.peopleIds ?? [],
      participants: p.participantIds,
      repliers: p.replyParticipantIds,
      title: p.summaryInfo,
      root: p.rootPreviewText,
      preview: p.replySource ? p.latestReplyPreviewText : undefined,
      senderName: p.lastSenderDisplayName,
      rootEdit: p.rootEdit,
      replyEdit: p.replySource?.edit,
    },
  };
}

/** Read tags, pins, schedules and agent state from their current owners even without a root. */
export const createCheckpointRoomReader = (
  room: Room,
  userId: string,
  statusMap = getRoomThreadSchedules(room).statusMap
) => {
  const snapshot = createCrossRoomThreadEntrySnapshot(room, statusMap);
  const jobs = roomThreadBackgroundJobs(room);
  const complete = hasCompleteServerThreadList(room);
  const receipts: RoomReceiptLookup = { room, targets: new Map() };
  const mainReadTs = getMainTimelineReadTs(room, userId, receipts);
  const unthreadedReadTs = unthreadedReceiptReadTs(room, userId, room, receipts);
  return (
    fact: AllThreadsFact,
    live: CrossRoomThreadIndexEntry | undefined,
    restored: CheckpointEvents | undefined,
    removed?: ReadonlySet<string>
  ): { entry?: CrossRoomThreadIndexEntry; retire: boolean } => {
    const id = fact.id;
    const root = getThreadRootCandidate(room, id);
    const restoredRoot = restored?.root;
    const knownRoot = preferCheckpointEvent(root, restoredRoot);
    const thread = room.getThread(id);
    const authoritativeCount =
      isServerListedThreadRoot(room, id) || hasLoadedEveryThreadReply(thread);
    if (
      removed?.has(id) ||
      knownRoot?.isRedacted() ||
      isNestedThreadReplyEvent(knownRoot) ||
      isKnownRedactedEventId(room, id)
    )
      return { retire: true };
    if (
      allThreadsFactReferences(
        fact,
        (id) => removed?.has(id) || isKnownRedactedEventId(room, id)
      ) ||
      (!live &&
        knownRoot &&
        !fact.indexed &&
        !isUnreadableYet(knownRoot) &&
        !isZeroReplyStandaloneThreadRootEvent(knownRoot, undefined, room)) ||
      (fact.indexed && complete && !authoritativeCount && !live)
    )
      return { entry: live, retire: true };

    const current = snapshot(id);
    const encrypted = room.hasEncryptionStateEvent() || knownRoot?.isEncrypted();
    const cached = encrypted ? undefined : fact.presentation;
    const localRoot =
      !live || knownRoot !== root || restored?.reply || restored?.title ? knownRoot : undefined;
    const reconstructed =
      localRoot && (!encrypted || localRoot.isEncrypted()) && !isUnreadableYet(localRoot)
        ? buildCrossRoomThreadIndexEntry({
            room,
            threadRootId: id,
            threadRootEvent: localRoot,
            currentUserId: userId,
            summaryInfo: restored?.title && getThreadSummaryEventInfo(restored.title),
            localPreviews: restored?.reply
              ? { ...getBundledThreadPreviews(room, localRoot), reply: restored.reply }
              : undefined,
            ...current,
          })
        : undefined;
    const localPresentation = reconstructed?.threadRecord.presentation;
    const livePresentation = live?.threadRecord.presentation;
    const p =
      (localPresentation?.latestReplyTs ?? -Infinity) >
      (livePresentation?.latestReplyTs ?? -Infinity)
        ? localPresentation
        : (livePresentation ?? localPresentation);
    const s = live?.threadRecord.status;
    const rootSenderId = knownRoot?.getSender() ?? cached?.rootSender ?? fact.senderId;
    // A pointer with no attributable sender/read state must not pass the ignore/Unread filters.
    if (!cached && (!rootSenderId || (fact.unread === undefined && !live && !reconstructed)))
      return { retire: false };
    const sameOrNewerReply =
      p?.latestReplyTs !== undefined &&
      p.latestReplyTs >= (cached?.latestTs ?? fact.unreadReplyTs ?? 0) &&
      (p.replySource?.eventId !== fact.replyId ||
        compareReplacementRevision(p.replySource?.edit, cached?.replyEdit) >= 0);
    const countDecreased = authoritativeCount && !!s && s.replyCount < (cached?.replyCount ?? 0);
    const definitiveReply = countDecreased || sameOrNewerReply;
    const definitiveRoot =
      !!live &&
      !!root &&
      !isUnreadableYet(root) &&
      compareReplacementRevision(livePresentation?.rootEdit, cached?.rootEdit) >= 0 &&
      compareReplacementRevision(livePresentation?.rootEdit, localPresentation?.rootEdit) >= 0;
    const rootPresentation = definitiveRoot
      ? livePresentation
      : (localPresentation ?? livePresentation);
    const useRootPresentation =
      compareReplacementRevision(rootPresentation?.rootEdit, cached?.rootEdit) >= 0;
    const rootPreviewText = useRootPresentation
      ? (rootPresentation?.rootPreviewText ?? cached?.root)
      : cached?.root;
    const replyText = definitiveReply
      ? p?.latestReplyPreviewText
      : (cached?.preview ?? p?.latestReplyPreviewText);
    const summaryInfo = pickLatestThreadSummaryInfo(
      cached?.title,
      localPresentation?.summaryInfo,
      livePresentation?.summaryInfo
    );
    const summaryText = summaryInfo?.summaryText;
    const lastSenderId = definitiveReply
      ? p?.lastSenderId
      : (cached?.latestSender ?? p?.lastSenderId);
    const lastSenderDisplayName =
      p?.lastSenderId === lastSenderId && p?.lastSenderDisplayName
        ? p.lastSenderDisplayName
        : cached?.latestSender === lastSenderId
          ? cached?.senderName
          : undefined;
    const liveTags = current.tagSnapshot?.content ?? { tags: {} };
    const tagContent = withPendingThreadTags(room.roomId, id, liveTags);
    const state = getThreadResolutionStatus({
      isResolved: isThreadResolved(tagContent, isThreadPinned(room, id)),
      tags: tagContent.tags,
    });
    const isStreaming = current.activeRunThreads.has(id);
    const replyCount =
      authoritativeCount && s
        ? s.replyCount
        : Math.max(
            s?.replyCount ?? 0,
            reconstructed?.threadRecord.status.replyCount ?? 0,
            cached?.replyCount ?? 0
          );
    const scheduled = current.scheduledStatus;
    const rootTs = live?.rootTs ?? cached?.rootTs ?? restoredRoot?.getTs() ?? fact.rootTs;
    const rootRead =
      rootSenderId === userId ||
      (rootTs ?? Infinity) <= mainReadTs ||
      isSeenThreadRoot(userId, room.roomId, id);
    const replyReadTs =
      (thread
        ? contextReceiptReadTs(room, userId, thread, receipts)
        : checkpointThreadReadTs(room, userId, id, unthreadedReadTs, receipts)) ?? -Infinity;
    const readByReceipt =
      rootRead && (fact.unreadReplyTs ?? cached?.latestTs ?? -Infinity) <= replyReadTs;
    const liveRead =
      definitiveRoot &&
      (!fact.indexed ||
        (definitiveReply && p === livePresentation) ||
        (authoritativeCount && hasLoadedEveryThreadReply(thread)));
    const isUnread =
      (liveRead || (s?.isUnread && (live?.lastActivityTs ?? 0) > fact.activity)
        ? s?.isUnread
        : undefined) ??
      (readByReceipt
        ? false
        : (cached?.unread ?? fact.unread ?? s?.isUnread ?? reconstructed?.isUnread ?? false));
    // A server count can arrive before its newest event or edit. Don't turn an older
    // timestamp from that page into a move unless there is actual evidence of a decrease.
    const activity =
      countDecreased && live
        ? live.lastActivityTs
        : Math.max(live?.lastActivityTs ?? 0, fact.activity);
    const entry: CrossRoomThreadIndexEntry = {
      roomId: room.roomId,
      roomName: room.name,
      threadRootId: id,
      key: getCrossRoomThreadIndexKey(room.roomId, id),
      indexedEventIds: [id],
      rootSenderId,
      rootTs,
      lastActivityTs: activity,
      isUnread,
      isResolved: state.isResolved,
      snoozedUntilTs: state.snoozedUntilTs,
      snoozedAtTs: state.snoozedAtTs,
      resolvedTs: state.isResolved ? current.tagSnapshot?.resolvedTs : undefined,
      hasAttention:
        !state.isResolved && (isUnread || isStreaming || scheduled.scheduledTaskCount > 0),
      isInvolved:
        definitiveReply && live
          ? live.isInvolved
          : ((live?.isInvolved || cached?.involved) ?? false),
      isForUser:
        definitiveReply && live ? live.isForUser : ((live?.isForUser || cached?.forUser) ?? false),
      summaryText: summaryText ?? rootPreviewText ?? '',
      rootPreviewText: rootPreviewText ?? '',
      searchableText: '',
      tags: state.tags,
      // Signals cache also serves live-only consumers; don't alias a live generation.
      generation: -(live?.generation ?? 0) - 1,
      threadRecord: {
        roomId: room.roomId,
        threadRootId: id,
        rootEventId: knownRoot?.getId() ?? id,
        absoluteIndex: 0,
        cache: { eventCount: 0, tailLoaded: false, relationSnapshotComplete: false },
        status: {
          ...(s ?? reconstructed?.threadRecord.status),
          ...state,
          ...scheduled,
          ...jobs.get(id),
          isStreaming,
          isUnread,
          replyCount,
          isKnownThreadRoot: s?.isKnownThreadRoot || fact.indexed,
          lastActivityTs: activity,
        },
        presentation: {
          ...p,
          summaryText,
          rootPreviewText,
          latestReplyPreviewText: replyText,
          rootEdit: useRootPresentation ? rootPresentation?.rootEdit : cached?.rootEdit,
          rootPreviewLocalization: useRootPresentation
            ? rootPresentation?.rootPreviewLocalization
            : undefined,
          replySource:
            definitiveReply || !cached
              ? p?.replySource
              : fact.replyId
                ? { eventId: fact.replyId, edit: cached.replyEdit, encrypted: false }
                : undefined,
          latestReplyPreviewLocalization: definitiveReply
            ? p?.latestReplyPreviewLocalization
            : undefined,
          latestReplyTs: definitiveReply ? p?.latestReplyTs : cached?.latestTs,
          summaryInfo,
          primarySummaryText: summaryText ?? rootPreviewText,
          recentThreadSummaryText: summaryText ?? rootPreviewText,
          messageCount:
            authoritativeCount && p
              ? p.messageCount
              : Math.max(p?.messageCount ?? 0, cached?.messageCount ?? 0),
          lastSenderId,
          lastSenderDisplayName,
          participantIds:
            definitiveReply && p
              ? p.participantIds
              : (cached?.participants ?? p?.participantIds ?? []),
          replyParticipantIds:
            definitiveReply && p
              ? p.replyParticipantIds
              : (cached?.repliers ?? p?.replyParticipantIds ?? []),
          peopleIds: definitiveReply && p ? p.peopleIds : (cached?.people ?? p?.peopleIds),
        },
      },
    };
    entry.searchableText = normalizeThreadSearchText(
      threadRecordSearchText(entry.threadRecord, (sender) => getMemberDisplayName(room, sender))
    );
    // Keep a richer summary/profile through rediscovery, not a vanished fact after handoff.
    const samePresentation =
      !cached ||
      (livePresentation?.summaryText === summaryText &&
        livePresentation?.lastSenderDisplayName === lastSenderDisplayName &&
        livePresentation?.rootPreviewText === rootPreviewText &&
        livePresentation?.latestReplyPreviewText === replyText);
    return {
      entry,
      retire:
        !!live &&
        definitiveRoot &&
        (authoritativeCount || !fact.indexed) &&
        liveRead &&
        samePresentation &&
        (!restored?.waiting?.length ||
          restored.waiting.every((event) => room.findEventById(event.getId() ?? ''))) &&
        live.lastActivityTs === activity &&
        live.isUnread === isUnread,
    };
  };
};
