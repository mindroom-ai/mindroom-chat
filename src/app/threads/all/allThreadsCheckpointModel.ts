import type { Room } from 'matrix-js-sdk';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getMemberDisplayName } from '../../matrix/room';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getMainTimelineReadTs } from '../../matrix/mainTimelineRead';
import {
  contextReceiptReadTs,
  unthreadedReceiptReadTs,
  type RoomReceiptLookup,
} from '../../matrix/receiptReadTs';
import { roomThreadBackgroundJobs } from '../../matrix/protocol/threadBackgroundJobs';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import { getThreadSummaryEventInfo } from '../../matrix/protocol/threadSummary';
import type { CheckpointEvents } from './allThreadsCheckpointWindow';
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
  getLatestVisibleReply,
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
  const thread = room.getThread(id);
  const bundled = getBundledThreadPreviews(room, root);
  const latest = thread && getLatestVisibleReply(thread);
  const pointer = {
    id,
    indexed,
    activity: entry.lastActivityTs,
    replyId: latest?.getId() ?? bundled.reply?.getId() ?? cached?.replyId,
    titleId: p.summaryInfo?.eventId ?? cached?.titleId,
  };
  if (room.hasEncryptionStateEvent() || root?.isEncrypted() || latest?.isEncrypted())
    return pointer;
  const inherited = cached?.presentation;
  const sources = new Set(
    [
      inherited?.root === p.rootPreviewText || inherited?.preview === p.latestReplyPreviewText
        ? inherited?.sources
        : undefined,
      [p.summaryInfo?.eventId, p.summaryInfo?.replacingEventId],
      [
        root?.replacingEvent()?.getId(),
        latest?.getId(),
        latest?.replacingEvent()?.getId(),
        bundled.reply?.getId(),
        bundled.reply?.replacingEvent()?.getId(),
      ],
    ]
      .flatMap((ids) => ids ?? [])
      .filter((source): source is string => !!source)
  );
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
      title: p.summaryText,
      root: p.rootPreviewText,
      preview: p.latestReplyPreviewText,
      senderName: p.lastSenderDisplayName,
      sources: [...sources],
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
  const unthreadedReadTs = unthreadedReceiptReadTs(room, userId, room, receipts) ?? -Infinity;
  return (
    fact: AllThreadsFact,
    live: CrossRoomThreadIndexEntry | undefined,
    restored: CheckpointEvents | undefined,
    removed?: ReadonlySet<string>
  ): { entry?: CrossRoomThreadIndexEntry; retire: boolean } => {
    const id = fact.id;
    const root = getThreadRootCandidate(room, id);
    const restoredRoot = restored?.root;
    const readableRestore =
      restoredRoot && !isUnreadableYet(restoredRoot) ? restoredRoot : undefined;
    const knownRoot =
      root && (!isUnreadableYet(root) || root.isRedacted()) ? root : (readableRestore ?? root);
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
      (removed && allThreadsFactReferences(fact, removed)) ||
      fact.presentation?.sources.some((source) => isKnownRedactedEventId(room, source)) ||
      (!live &&
        knownRoot &&
        !fact.indexed &&
        !isZeroReplyStandaloneThreadRootEvent(knownRoot, undefined, room)) ||
      (fact.indexed && complete && !authoritativeCount && !live)
    )
      return { entry: live, retire: true };

    const current = snapshot(id);
    const cached =
      room.hasEncryptionStateEvent() || knownRoot?.isEncrypted() ? undefined : fact.presentation;
    const reconstructed =
      (!live || (knownRoot === readableRestore && !live.rootPreviewText)) &&
      knownRoot &&
      (!room.hasEncryptionStateEvent() || knownRoot.isEncrypted()) &&
      !isUnreadableYet(knownRoot)
        ? buildCrossRoomThreadIndexEntry({
            room,
            threadRootId: id,
            threadRootEvent: knownRoot,
            currentUserId: userId,
            summaryInfo: restored?.title && getThreadSummaryEventInfo(restored.title),
            localPreviews: restored?.reply
              ? { ...getBundledThreadPreviews(room, knownRoot), reply: restored.reply }
              : undefined,
            ...current,
          })
        : undefined;
    if (reconstructed && !cached) {
      const activity = Math.max(reconstructed.lastActivityTs, fact.activity);
      return {
        entry: {
          ...reconstructed,
          generation: -1,
          lastActivityTs: activity,
          threadRecord: {
            ...reconstructed.threadRecord,
            status: { ...reconstructed.threadRecord.status, lastActivityTs: activity },
          },
        },
        retire: false,
      };
    }
    if (!cached && live)
      return {
        entry: live,
        retire: !!root && !isUnreadableYet(root) && (authoritativeCount || !fact.indexed),
      };
    // Ciphertext that could not be read can lend its identity and order, never stale card text.
    const p = (live ?? reconstructed)?.threadRecord.presentation;
    const s = live?.threadRecord.status;
    const sameOrNewerReply =
      p?.latestReplyTs !== undefined && p.latestReplyTs >= (cached?.latestTs ?? 0);
    const countDecreased = authoritativeCount && !!s && s.replyCount < (cached?.replyCount ?? 0);
    const definitiveReply = countDecreased || sameOrNewerReply;
    const definitiveRoot =
      !!p && !!root && !root.isDecryptionFailure() && root.getType() !== 'm.room.encrypted';
    const rootPreviewText = definitiveRoot
      ? p?.rootPreviewText
      : (p?.rootPreviewText ?? cached?.root);
    const replyText = definitiveReply
      ? p?.latestReplyPreviewText
      : (cached?.preview ?? p?.latestReplyPreviewText);
    const summaryText = p?.summaryText ?? cached?.title;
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
        : Math.max(s?.replyCount ?? 0, cached?.replyCount ?? 0);
    const scheduled = current.scheduledStatus;
    const rootRead =
      (cached?.rootTs ?? knownRoot?.getTs() ?? Infinity) <= mainReadTs ||
      isSeenThreadRoot(userId, room.roomId, id);
    const replyReadTs = thread
      ? (contextReceiptReadTs(room, userId, thread, receipts) ?? -Infinity)
      : unthreadedReadTs;
    const readByReceipt = rootRead && (cached?.latestTs ?? -Infinity) <= replyReadTs;
    const isUnread =
      (definitiveReply || (!fact.indexed && definitiveRoot) ? s?.isUnread : undefined) ??
      (readByReceipt ? false : (cached?.unread ?? s?.isUnread ?? false));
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
      rootSenderId: root?.getSender() ?? restoredRoot?.getSender() ?? cached?.rootSender,
      rootTs: live?.rootTs ?? cached?.rootTs ?? restoredRoot?.getTs(),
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
          ...s,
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
          rootPreviewLocalization: definitiveRoot ? p?.rootPreviewLocalization : undefined,
          latestReplyPreviewLocalization: definitiveReply
            ? p?.latestReplyPreviewLocalization
            : undefined,
          latestReplyTs: definitiveReply ? p?.latestReplyTs : cached?.latestTs,
          summaryInfo: p?.summaryInfo,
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
      (p?.summaryText === summaryText &&
        p?.lastSenderDisplayName === lastSenderDisplayName &&
        p?.latestReplyPreviewText === replyText);
    return {
      entry,
      retire:
        !!live &&
        definitiveRoot &&
        (authoritativeCount || !fact.indexed) &&
        samePresentation &&
        live.lastActivityTs === activity &&
        live.isUnread === isUnread,
    };
  };
};
