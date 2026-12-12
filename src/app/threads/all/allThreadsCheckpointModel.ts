import { Direction, RelationType, type MatrixEvent, type Room, type Thread } from 'matrix-js-sdk';
import { compareReplacementRevision, isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getMainTimelineReadTs } from '../../matrix/mainTimelineRead';
import {
  checkpointThreadReadTs,
  contextReceiptReadTs,
  unthreadedReceiptReadTs,
  type RoomReceiptLookup,
} from '../../matrix/receiptReadTs';
import { getMemberDisplayName } from '../../matrix/room';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import {
  getThreadSummaryEventInfo,
  pickLatestThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { getThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import { preferCheckpointEvent } from './allThreadsCheckpointWindow';
import type { AllThreadsLocalEvents } from './allThreadsRoomSnapshot';
import {
  allThreadsFactReferences,
  type AllThreadsFact,
} from '../../event-store/cache/eventRepository';
import {
  isNestedThreadReplyEvent,
  isZeroReplyStandaloneThreadRootEvent,
} from '../../event-store/threads/compactThreadRootData';
import {
  hasAgentPostForUser,
  isUserInvolvedInThread,
  withDetachedReply,
} from '../../event-store/threads/threadInvolvement';
import { getBundledThreadPreviews } from '../../event-store/threads/threadBundledPreviews';
import { getListedReplyEvidence } from '../../matrix/client/threadReplyCounts';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import {
  getPreferredVisibleThreadReplyEvents,
  getThreadRootCandidate,
  hasLoadedEveryThreadReply,
  isVisibleThreadReplyEvent,
} from '../../event-store/threads/threadUtils';
import {
  getUnreadThreadReply,
  getThreadListRoot,
  hasCompleteServerThreadList,
} from '../../event-store/threads/roomThreadList';
import {
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { getFinishingEdit, getThreadReplyActivityTs } from '../../event-store/threads/streamFinish';

const replyEvidence = (
  thread: Thread | null | undefined,
  live?: CrossRoomThreadIndexEntry,
  fact?: AllThreadsFact
) => {
  const complete =
    hasLoadedEveryThreadReply(thread) &&
    thread?.getUnfilteredTimelineSet().getLiveTimeline().getPaginationToken(Direction.Backward) ===
      null;
  const summary = getListedReplyEvidence(thread);
  const exactCount = complete
    ? getPreferredVisibleThreadReplyEvents(thread).filter((event) => event.status === null).length
    : summary?.count;
  // The displayed preview can be an earlier reply when the newest event is a title or is opaque.
  const replyId =
    (!complete && summary?.replyId) ||
    live?.threadRecord.presentation.replySource?.eventId ||
    getThreadSummaryReply(thread)?.getId();
  const decreased =
    exactCount !== undefined && exactCount < (fact?.replyCount ?? (fact?.replyId ? 1 : 0));
  const partial = !complete && exactCount !== 0;
  return {
    exactCount,
    replyId,
    complete,
    decreased,
    superseded: exactCount === 0 || ((complete || decreased) && fact?.replyId !== replyId),
    keepPeople: partial && !decreased,
    keepOwnReply: partial && (!decreased || fact?.ownReplyId === replyId),
  };
};
type ReplyEvidence = ReturnType<typeof replyEvidence>;

const ownEncryptedReplyId = (room: Room, rootId: string, event?: MatrixEvent) => {
  const id = event?.getId();
  if (
    !id?.startsWith('$') ||
    !event?.isEncrypted() ||
    event.status ||
    event.getSender() !== room.myUserId ||
    !isVisibleThreadReplyEvent(event, room) ||
    isKnownRedactedEventId(room, id)
  )
    return undefined;
  const relation = event.getWireContent()['m.relates_to'];
  return relation?.rel_type === RelationType.Thread && relation.event_id === rootId
    ? id
    : undefined;
};

const missingReplyParticipation = (
  room: Room,
  fact: AllThreadsFact | undefined,
  evidence: ReplyEvidence,
  localReply?: MatrixEvent
) => {
  const source = fact?.presentation?.replyParticipation;
  if (
    fact &&
    source &&
    !evidence.complete &&
    evidence.exactCount !== 0 &&
    (!evidence.decreased || source.eventId === evidence.replyId) &&
    source.eventId !== localReply?.getId() &&
    !room.getThread(fact.id)?.findEventById(source.eventId) &&
    (!source.agentId || isTrustedMindroomAgent(source.agentId, room.myUserId, room))
  )
    return source;
  return undefined;
};

const plaintextParticipation = (
  room: Room,
  root: MatrixEvent | undefined,
  evidence: ReplyEvidence,
  cached: AllThreadsFact | undefined,
  local: AllThreadsLocalEvents | undefined,
  thread: Thread | null | undefined
) => {
  const heldRoot = preferCheckpointEvent(root, local?.root);
  const knownRoot = heldRoot && !isUnreadableYet(heldRoot);
  const saved = cached?.presentation;
  const userId = room.myUserId;
  const rootInput = {
    room,
    rootEvent: heldRoot,
    userId,
    thread: undefined,
    visibleReplies: [],
    bundledPreviews: {},
  };
  const visible = withDetachedReply(getPreferredVisibleThreadReplyEvents(thread), local?.reply);
  const involvedReply = visible.findLast((event) =>
    isUserInvolvedInThread({ thread: undefined, userId, visibleReplies: [event] })
  );
  if (!involvedReply && !evidence.complete) {
    const summary = getThreadSummaryReply(thread);
    const bundle = getBundledThreadPreviews(room, heldRoot).reply;
    if (summary && isVisibleThreadReplyEvent(summary, room)) visible.push(summary);
    if (bundle) visible.push(bundle);
  }
  const attributed = !involvedReply
    ? visible.findLast((event) =>
        hasAgentPostForUser({ room, thread: undefined, userId, visibleReplies: [event] })
      )
    : undefined;
  const eventId = (involvedReply ?? attributed)?.getId();
  return {
    // Root and reply evidence expire independently. A readable root can disprove an old mention.
    involved: knownRoot ? isUserInvolvedInThread(rootInput) : (saved?.involved ?? false),
    forUser: knownRoot ? hasAgentPostForUser(rootInput) : (saved?.forUser ?? false),
    replyParticipation: eventId
      ? { eventId, agentId: attributed?.getSender() }
      : missingReplyParticipation(room, cached, evidence, local?.reply),
  };
};

export function checkpointFact(
  room: Room,
  entry: CrossRoomThreadIndexEntry,
  indexed: boolean,
  cached?: AllThreadsFact,
  local?: AllThreadsLocalEvents
): AllThreadsFact {
  const id = entry.threadRootId;
  const root = getThreadRootCandidate(room, id) ?? getThreadListRoot(room, id);
  const { presentation: p, status } = entry.threadRecord;
  const thread = room.getThread(id);
  const encrypted =
    room.hasEncryptionStateEvent() ||
    root?.isEncrypted() ||
    local?.root?.isEncrypted() ||
    local?.title?.isEncrypted() ||
    p.replySource?.encrypted;
  const evidence = replyEvidence(thread, entry, cached);
  const { complete, exactCount, replyId, decreased, superseded } = evidence;
  const replyCount = exactCount ?? Math.max(cached?.replyCount ?? 0, status.replyCount);
  const saved = cached?.presentation;
  const hasReplies = exactCount !== 0;
  const keepReply =
    !superseded &&
    (!p.replySource ||
      (p.latestReplyTs ?? 0) < (saved?.latestTs ?? 0) ||
      (p.replySource.eventId === cached?.replyId &&
        compareReplacementRevision(p.replySource.edit, saved?.replyEdit) < 0));
  const missingRoot = !root || isUnreadableYet(root);
  const keepRoot =
    !!saved && (missingRoot || compareReplacementRevision(p.rootEdit, saved.rootEdit) < 0);
  const title = pickLatestThreadSummaryInfo(p.summaryInfo, saved?.title);
  const activity = decreased
    ? entry.lastActivityTs
    : Math.max(entry.lastActivityTs, cached?.activity ?? 0);
  const unread =
    entry.isUnread ||
    ((missingRoot || (indexed && !complete && keepReply)) && (cached?.unread ?? false));
  const pointer = {
    id,
    indexed,
    activity,
    replyId: hasReplies
      ? ((keepReply ? cached?.replyId : undefined) ?? p.replySource?.eventId)
      : undefined,
    titleId: title?.eventId,
    waitingIds: !local && !thread ? cached?.waitingIds?.slice() : undefined,
    replyCount,
    senderId: entry.rootSenderId ?? cached?.senderId,
    rootTs: entry.rootTs ?? cached?.rootTs,
    unread,
  };
  if (encrypted) {
    const { senderId } = pointer;
    const editIds = [
      p.rootEdit?.eventId,
      p.replySource?.edit?.eventId,
      p.summaryInfo?.replacingEventId,
    ].filter((id): id is string => !!id);
    // The sender and direct thread relation are visible on the encrypted envelope. Never copy
    // `isInvolved` or `isForUser` here: either can depend on a decrypted mention or agent relay.
    const ownReply = (event?: MatrixEvent) => ownEncryptedReplyId(room, id, event);
    const ownReplyId =
      senderId === room.myUserId || exactCount === 0
        ? undefined
        : (getPreferredVisibleThreadReplyEvents(thread).findLast(ownReply)?.getId() ??
          (!complete ? ownReply(getThreadSummaryReply(thread)) : undefined) ??
          ownReply(local?.reply) ??
          (evidence.keepOwnReply ? cached?.ownReplyId : undefined));
    const unreadReply = thread && getUnreadThreadReply(thread, room.myUserId);
    return {
      ...pointer,
      replyId: hasReplies ? (pointer.replyId ?? replyId) : undefined,
      ownReplyId,
      titleId: pointer.titleId ?? cached?.titleId,
      editIds: editIds.length ? editIds : cached?.editIds,
      replyCount: root || !indexed || cached?.replyCount !== undefined ? replyCount : undefined,
      unread: senderId ? unread : undefined,
      unreadReplyTs: unread
        ? ((unreadReply &&
            getThreadReplyActivityTs(unreadReply, getFinishingEdit(unreadReply, thread))) ??
          (!superseded ? cached?.unreadReplyTs : undefined))
        : undefined,
    };
  }
  const lastReply = keepReply ? saved : undefined;
  const latestSender = lastReply?.preview ? lastReply.latestSender : p.lastSenderId;
  const retained = evidence.keepPeople ? saved : undefined;
  const people = (live: readonly string[] = [], old: readonly string[] = []) => [
    ...new Set([...live, ...old]),
  ];
  return {
    ...pointer,
    presentation: {
      ...plaintextParticipation(room, root, evidence, cached, local, thread),
      latestTs: lastReply?.latestTs ?? p.latestReplyTs,
      latestSender,
      people: people(p.peopleIds, retained?.people),
      participants: people(p.participantIds, retained?.participants).slice(0, 3),
      title,
      root: keepRoot ? saved?.root : p.rootPreviewText,
      preview: hasReplies
        ? (lastReply?.preview ?? (p.replySource ? p.latestReplyPreviewText : undefined))
        : undefined,
      senderName:
        (latestSender ? getMemberDisplayName(room, latestSender) : undefined) ??
        (latestSender === saved?.latestSender ? saved?.senderName : undefined) ??
        p.lastSenderDisplayName,
      rootEdit: keepRoot ? saved?.rootEdit : p.rootEdit,
      replyEdit: hasReplies ? (lastReply?.replyEdit ?? p.replySource?.edit) : undefined,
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
    restored: AllThreadsLocalEvents | undefined
  ): {
    entry?: CrossRoomThreadIndexEntry;
    local?: AllThreadsLocalEvents;
    removed?: true;
    superseded?: boolean;
  } => {
    const id = fact.id;
    const thread = room.getThread(id);
    const evidence = replyEvidence(thread, live, fact);
    const { complete, exactCount, decreased, superseded } = evidence;
    const listed = getThreadListRoot(room, id);
    const liveRoot = getThreadRootCandidate(room, id) ?? listed;
    const encrypted =
      room.hasEncryptionStateEvent() || liveRoot?.isEncrypted() || restored?.root?.isEncrypted();
    const permitted = (event: MatrixEvent | undefined) =>
      !encrypted || event?.isEncrypted() ? event : undefined;
    const localRoot = permitted(restored?.root);
    const root = preferCheckpointEvent(liveRoot, localRoot);
    const gone = (id: string) => isKnownRedactedEventId(room, id);
    if (gone(id) || root?.isRedacted() || isNestedThreadReplyEvent(root)) return { removed: true };
    if (
      allThreadsFactReferences(fact, gone) ||
      (!live &&
        (fact.indexed
          ? fullyListed && !listed && !complete
          : root &&
            !isUnreadableYet(root) &&
            !isZeroReplyStandaloneThreadRootEvent(root, undefined, room)))
    )
      return { entry: live, removed: true };

    const saved = encrypted ? undefined : fact.presentation;
    const rootSender = root?.getSender() ?? live?.rootSenderId ?? fact.senderId;
    const rootTs = root?.getTs() ?? live?.rootTs ?? fact.rootTs;
    if (!saved && (!rootSender || (fact.unread === undefined && !live && !root)))
      return { entry: live };

    const current = live?.threadRecord.presentation;
    const cachedReply = !superseded ? permitted(restored?.reply) : undefined;
    const summaryReply = cachedReply ? getThreadSummaryReply(thread) : undefined;
    const liveReply =
      cachedReply &&
      (thread?.findEventById(cachedReply.getId()!) ??
        (summaryReply?.getId() === cachedReply.getId() ? summaryReply : undefined));
    const preferredReply = permitted(preferCheckpointEvent(liveReply, cachedReply));
    const detached =
      preferredReply && isVisibleThreadReplyEvent(preferredReply, room)
        ? preferredReply
        : undefined;
    // A pending question may also be the detached preview. Do not reintroduce a displaced
    // reply through its waiting pointer, or inject missing replies into a fully loaded history.
    const waiting = restored?.waiting?.filter(
      (event) =>
        permitted(event) &&
        exactCount !== 0 &&
        (!superseded || event.getId() !== fact.replyId) &&
        (!complete || !!thread?.findEventById(event.getId()!))
    );
    const retained = evidence.keepPeople ? saved : undefined;
    const missingRoot = !root || isUnreadableYet(root);
    const replyParticipation = saved && missingReplyParticipation(room, fact, evidence, detached);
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
          : fact.unread;

    const localTitle = permitted(restored?.title);
    const detachedRoot = root !== liveRoot ? localRoot : undefined;
    const local =
      detachedRoot || detached || localTitle || waiting?.length
        ? { root: detachedRoot, reply: detached, title: localTitle, waiting }
        : undefined;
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
        replyCount: fact.replyCount,
        indexed: fact.indexed,
        activity: decreased ? undefined : fact.activity,
        involved:
          (missingRoot && saved?.involved) ||
          (!!replyParticipation && !replyParticipation.agentId) ||
          (!!encrypted && userId === room.myUserId && evidence.keepOwnReply && !!fact.ownReplyId),
        forUser:
          (missingRoot && saved?.forUser && isTrustedMindroomAgent(rootSender, userId, room)) ||
          !!replyParticipation?.agentId ||
          (fact.senderId !== userId && retained?.people.includes(userId)),
        people: retained?.people,
        participants: retained?.participants,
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
    // Signals cache also serves live-only consumers; don't alias a live generation.
    return { entry: { ...entry, generation: -(live?.generation ?? 0) - 1 }, local, superseded };
  };
};
