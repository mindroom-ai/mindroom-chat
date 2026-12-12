import type { Room } from 'matrix-js-sdk';
import { isRecord } from '../../lib/isRecord';
import { compareReplacementRevision, isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getMainTimelineReadTs } from '../../matrix/mainTimelineRead';
import {
  checkpointThreadReadTs,
  contextReceiptReadTs,
  unthreadedReceiptReadTs,
  type RoomReceiptLookup,
} from '../../matrix/receiptReadTs';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import {
  getThreadSummaryEventInfo,
  pickLatestThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { getThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import { preferCheckpointEvent, type CheckpointEvents } from './allThreadsCheckpointWindow';
import {
  allThreadsFactReferences,
  type AllThreadsFact,
} from '../../event-store/cache/eventRepository';
import {
  isNestedThreadReplyEvent,
  isZeroReplyStandaloneThreadRootEvent,
} from '../../event-store/threads/compactThreadRootData';
import { getKnownThreadReplyCount } from '../../event-store/threads/threadRecord';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import {
  getThreadRootCandidate,
  getVisibleThreadMessageCount,
  hasLoadedEveryThreadReply,
} from '../../event-store/threads/threadUtils';
import {
  getUnreadThreadReply,
  getServerListedThreadRoot,
  hasCompleteServerThreadList,
} from '../../event-store/threads/roomThreadList';
import {
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { getFinishingEdit, getThreadReplyActivityTs } from '../../event-store/threads/streamFinish';

const replyEvidence = (room: Room, id: string, live?: CrossRoomThreadIndexEntry) => {
  const thread = room.getThread(id);
  const listed = getServerListedThreadRoot(room, id);
  const complete = hasLoadedEveryThreadReply(thread);
  const exactCount = complete
    ? getVisibleThreadMessageCount(thread)
    : listed
      ? (live?.threadRecord.status.replyCount ?? getKnownThreadReplyCount(listed))
      : undefined;
  // Even without keys, the wire summary can identify a replacement. The displayed preview
  // may instead be a surviving conversation reply when the latest event was a title notice.
  const relations: unknown = listed?.getUnsigned()?.['m.relations'];
  const bundle = isRecord(relations) && relations['m.thread'];
  const latest = isRecord(bundle) && bundle.latest_event;
  const wireLatest = isRecord(latest) && latest.event_id;
  const replyId =
    live?.threadRecord.presentation.replySource?.eventId ??
    getThreadSummaryReply(thread)?.getId() ??
    (typeof wireLatest === 'string' ? wireLatest : undefined);
  return { exactCount, replyId, complete, listed };
};

const previousCount = (fact: AllThreadsFact | undefined) =>
  fact?.replyCount ?? fact?.presentation?.replyCount;
const countDecreased = (fact: AllThreadsFact | undefined, count: number | undefined) =>
  count !== undefined && count < (previousCount(fact) ?? (fact?.replyId ? 1 : 0));
const replyWasReplaced = (
  fact: AllThreadsFact | undefined,
  count: number | undefined,
  id: string | undefined
) => count === 0 || (countDecreased(fact, count) && fact?.replyId !== id);

export function checkpointFact(
  room: Room,
  entry: CrossRoomThreadIndexEntry,
  indexed: boolean,
  cached?: AllThreadsFact
): AllThreadsFact {
  const id = entry.threadRootId;
  const root = getThreadRootCandidate(room, id) ?? getServerListedThreadRoot(room, id);
  const { presentation: p, status } = entry.threadRecord;
  const pointer = {
    id,
    indexed,
    activity: entry.lastActivityTs,
    replyId: p.replySource?.eventId,
    titleId: p.summaryInfo?.eventId,
  };
  if (room.hasEncryptionStateEvent() || root?.isEncrypted() || p.replySource?.encrypted) {
    const senderId = entry.rootSenderId;
    const { exactCount, replyId } = replyEvidence(room, id, entry);
    const keepPointer = !replyWasReplaced(cached, exactCount, replyId);
    const editIds = [
      p.rootEdit?.eventId,
      p.replySource?.edit?.eventId,
      p.summaryInfo?.replacingEventId,
    ].filter((id): id is string => !!id);
    const thread = room.getThread(id);
    const unreadReply = thread && getUnreadThreadReply(thread, room.myUserId);
    return {
      ...pointer,
      replyId: pointer.replyId ?? replyId ?? (keepPointer ? cached?.replyId : undefined),
      titleId: pointer.titleId ?? cached?.titleId,
      editIds: editIds.length ? editIds : cached?.editIds,
      replyCount:
        root || !indexed || cached?.replyCount !== undefined ? status.replyCount : undefined,
      senderId,
      rootTs: entry.rootTs,
      unread: senderId ? entry.isUnread : undefined,
      unreadReplyTs: entry.isUnread
        ? ((unreadReply &&
            getThreadReplyActivityTs(unreadReply, getFinishingEdit(unreadReply, thread))) ??
          (keepPointer ? cached?.unreadReplyTs : undefined))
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

/** Add missing evidence to the ordinary cross-room record, before filtering or grouping. */
export const createCheckpointRoomReader = (
  room: Room,
  userId: string,
  statusMap = getRoomThreadSchedules(room).statusMap
) => {
  const snapshot = createCrossRoomThreadEntrySnapshot(room, statusMap);
  const fullyListed = hasCompleteServerThreadList(room);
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
    const { listed, complete, exactCount, replyId } = replyEvidence(room, id, live);
    const thread = room.getThread(id);
    const liveRoot = getThreadRootCandidate(room, id) ?? listed;
    const encrypted =
      room.hasEncryptionStateEvent() || liveRoot?.isEncrypted() || restored?.root?.isEncrypted();
    const localRoot = !encrypted || restored?.root?.isEncrypted() ? restored?.root : undefined;
    const root = preferCheckpointEvent(liveRoot, localRoot);
    const gone = (id: string) => removed?.has(id) === true || isKnownRedactedEventId(room, id);
    if (gone(id) || root?.isRedacted() || isNestedThreadReplyEvent(root)) return { retire: true };
    if (
      allThreadsFactReferences(fact, gone) ||
      (!live &&
        (fact.indexed
          ? fullyListed && !listed && !complete
          : root &&
            !isUnreadableYet(root) &&
            !isZeroReplyStandaloneThreadRootEvent(root, undefined, room)))
    )
      return { entry: live, retire: true };

    const saved = encrypted ? undefined : fact.presentation;
    const rootSender =
      root?.getSender() ?? live?.rootSenderId ?? saved?.rootSender ?? fact.senderId;
    const rootTs = root?.getTs() ?? live?.rootTs ?? saved?.rootTs ?? fact.rootTs;
    if (!saved && (!rootSender || (fact.unread === undefined && !live && !root)))
      return { retire: false };

    const current = live?.threadRecord.presentation;
    const superseded =
      replyWasReplaced(fact, exactCount, replyId) || (complete && replyId !== fact.replyId);
    const detached =
      !superseded && (!encrypted || restored?.reply?.isEncrypted()) ? restored?.reply : undefined;
    const retainPeople = !complete && exactCount !== 0;
    const hasLiveRoot =
      !!live &&
      !!liveRoot &&
      !isUnreadableYet(liveRoot) &&
      root === liveRoot &&
      compareReplacementRevision(current?.rootEdit, saved?.rootEdit) >= 0;
    const hasLiveReply =
      superseded ||
      (current?.latestReplyTs !== undefined &&
        current.latestReplyTs >= (saved?.latestTs ?? fact.unreadReplyTs ?? 0) &&
        (current.replySource?.eventId !== fact.replyId ||
          compareReplacementRevision(current.replySource?.edit, saved?.replyEdit) >= 0));
    const replyReadTs = thread
      ? contextReceiptReadTs(room, userId, thread, receipts)
      : checkpointThreadReadTs(room, userId, id, unthreadedReadTs, receipts);
    const rootRead =
      rootSender === userId ||
      (rootTs ?? Infinity) <= mainReadTs ||
      isSeenThreadRoot(userId, room.roomId, id);
    const read =
      rootRead &&
      (fact.unreadReplyTs ?? saved?.latestTs ?? -Infinity) <= (replyReadTs ?? -Infinity);
    const liveRead = hasLiveRoot && (!fact.indexed || complete || hasLiveReply);
    const unread =
      liveRead || (live?.isUnread && live.lastActivityTs > fact.activity)
        ? live?.isUnread
        : read
          ? false
          : (saved?.unread ?? fact.unread);

    const localTitle = !encrypted || restored?.title?.isEncrypted() ? restored?.title : undefined;
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: id,
      threadRootEvent: root ?? null,
      currentUserId: userId,
      summaryInfo: pickLatestThreadSummaryInfo(
        current?.summaryInfo,
        saved?.title,
        localTitle && getThreadSummaryEventInfo(localTitle)
      ),
      ...snapshot(id),
      evidence: {
        rootSender,
        rootTs,
        unread,
        exactReplyCount: exactCount,
        replyCount: previousCount(fact),
        indexed: fact.indexed,
        activity:
          countDecreased(fact, exactCount) && live
            ? live.lastActivityTs
            : Math.max(live?.lastActivityTs ?? 0, fact.activity),
        involved: retainPeople && saved?.involved,
        forUser: retainPeople && saved?.forUser,
        people: retainPeople ? saved?.people : undefined,
        participants: retainPeople ? saved?.participants : undefined,
        repliers: retainPeople ? saved?.repliers : undefined,
        preview: {
          root: saved && { text: saved.root, edit: saved.rootEdit },
          detachedReply: detached,
          reply:
            !superseded && saved?.preview && fact.replyId
              ? {
                  text: saved.preview,
                  ts: saved.latestTs,
                  senderId: saved.latestSender,
                  source: { eventId: fact.replyId, edit: saved.replyEdit, encrypted: false },
                }
              : undefined,
          sender: saved?.latestSender
            ? { id: saved.latestSender, name: saved.senderName }
            : undefined,
        },
      },
    })!;
    // Identical current presentation is a handoff only when current coverage also accounts
    // for the saved row. A partial reply and a missing profile do not constitute that proof.
    const p = entry.threadRecord.presentation;
    const retire =
      !!live &&
      liveRead &&
      (exactCount !== undefined || !fact.indexed) &&
      !restored?.waiting?.some((event) => !room.findEventById(event.getId() ?? '')) &&
      entry.lastActivityTs === live.lastActivityTs &&
      entry.isUnread === live.isUnread &&
      entry.isInvolved === live.isInvolved &&
      entry.isForUser === live.isForUser &&
      current?.summaryText === p.summaryText &&
      current?.rootPreviewText === p.rootPreviewText &&
      current?.lastSenderDisplayName === p.lastSenderDisplayName &&
      current?.latestReplyPreviewText === p.latestReplyPreviewText &&
      (['peopleIds', 'participantIds', 'replyParticipantIds'] as const).every(
        (key) => p[key]?.join('\0') === current?.[key]?.join('\0')
      );
    // Signals cache also serves live-only consumers; don't alias a live generation.
    return {
      entry: retire ? live : { ...entry, generation: -(live?.generation ?? 0) - 1 },
      retire,
    };
  };
};
