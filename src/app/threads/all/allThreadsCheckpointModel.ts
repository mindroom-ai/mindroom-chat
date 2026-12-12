import { Direction, RelationType, type MatrixEvent, type Room, type Thread } from 'matrix-js-sdk';
import {
  compareReplacementRevision,
  getReplacementRevision,
  isKnownRedactedEventId,
} from '../../matrix/eventRevision';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getSummaryLatestEvent } from '../../event-store/cache/cachedThreadSummary';
import { isRecord } from '../../lib/isRecord';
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
import {
  getThreadSummaryReply,
  getThreadSummaryReplyThrough,
} from '../../matrix/client/unopenedThreadEdits';
import { hasCheckpointThreadEvidence, preferCheckpointEvent } from './allThreadsCheckpointWindow';
import { scrubAllThreadsLocalEvents, type AllThreadsLocalEvents } from './allThreadsRoomSnapshot';
import { scrubAllThreadsFact, type AllThreadsFact } from '../../event-store/cache/eventRepository';
import {
  isNestedThreadReplyEvent,
  isZeroReplyStandaloneThreadRootEvent,
} from '../../event-store/threads/compactThreadRootData';
import {
  hasAgentPostForUser,
  isUserInvolvedInThread,
  withDetachedReply,
} from '../../event-store/threads/threadInvolvement';
import {
  getBundledThreadPreviews,
  getRootThreadBundle,
  type ThreadBundleEvidence,
  getThreadPreviewRevisionTs,
} from '../../event-store/threads/threadBundledPreviews';
import {
  latestThreadReplyPoint,
  reconcileThreadReplyCount,
  threadReplyPoint,
  type ThreadReplyObservation,
} from '../../matrix/client/threadReplyCounts';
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

export const replyEvidence = (
  thread: Thread | null | undefined,
  live?: CrossRoomThreadIndexEntry,
  fact?: AllThreadsFact,
  previous?: ThreadReplyObservation,
  omissionProvesZero = false
) => {
  const complete =
    omissionProvesZero ||
    (thread?.getUnfilteredTimelineSet().getLiveTimeline().getPaginationToken(Direction.Backward) ===
      null &&
      hasLoadedEveryThreadReply(thread));
  const point = fact?.confirmedCount;
  const retained =
    point && fact?.replyCount !== undefined
      ? { count: fact.replyCount, through: point === true ? undefined : point }
      : undefined;
  const summary = complete ? undefined : reconcileThreadReplyCount(thread, retained, previous);
  const confirmed = complete
    ? getPreferredVisibleThreadReplyEvents(thread).filter((event) => event.status === null)
    : undefined;
  const exactCount = confirmed?.length ?? summary?.count;
  const through = confirmed ? latestThreadReplyPoint(confirmed) : summary?.through;
  const serverReply = summary?.serverReply;
  const fallbackReply =
    serverReply ?? threadReplyPoint(getThreadSummaryReplyThrough(thread, through?.ts));
  // The displayed preview can be an earlier reply when the newest event is a title or is opaque.
  const replyId =
    serverReply?.eventId ||
    live?.threadRecord.presentation.replySource?.eventId ||
    fallbackReply?.eventId;
  const decreased =
    exactCount !== undefined && exactCount < (fact?.replyCount ?? (fact?.replyId ? 1 : 0));
  const partial = !complete && exactCount !== 0;
  const participated =
    summary?.serverParticipated ??
    (!decreased && typeof point === 'object' && point.viewerParticipated);
  return {
    exactCount,
    through: through && {
      ...through,
      viewerParticipated: partial && participated ? (true as const) : undefined,
    },
    observation: summary?.observation,
    replyId,
    fallbackReply,
    complete,
    decreased,
    superseded: exactCount === 0 || ((complete || decreased) && fact?.replyId !== replyId),
    keepPeople: partial && !decreased,
    keepOwnReply: partial && (!decreased || fact?.ownReplyId === replyId),
  };
};
type ReplyEvidence = ReturnType<typeof replyEvidence>;
type CheckpointProjection = {
  entry?: CrossRoomThreadIndexEntry;
  local?: AllThreadsLocalEvents;
  removed?: true;
  staleRoot?: boolean;
  evidence?: ReplyEvidence;
};

// An absent or weaker observation cannot displace a pointer. A dated event beats an undated one.
const keepsPointer = (
  id?: string,
  ts?: number,
  candidateId?: string,
  candidateTs?: number,
  sameIdOrder = 0
) => {
  if (!id || !candidateId) return !!id;
  if (candidateId === id && sameIdOrder !== 0) return sameIdOrder < 0;
  return candidateTs === undefined || (ts !== undefined && candidateTs < ts);
};

type ReplyPointer = Pick<AllThreadsFact, 'replyId' | 'replyTs' | 'replyEdit'>;
const presentationReply = (
  p: CrossRoomThreadIndexEntry['threadRecord']['presentation'] | undefined
): ReplyPointer => ({
  replyId: p?.replySource?.eventId,
  replyTs: p?.latestReplyTs,
  replyEdit: p?.replySource?.edit,
});

const keepsReply = (
  fact: AllThreadsFact | undefined,
  { replyId, replyTs, replyEdit }: ReplyPointer,
  local?: MatrixEvent
) =>
  keepsPointer(
    fact?.replyId,
    fact?.replyTs ?? (local && getThreadPreviewRevisionTs(local)),
    replyId,
    replyTs,
    compareReplacementRevision(replyEdit, fact?.replyEdit)
  );

const threadBundleForCheckpoint = (
  root: MatrixEvent | undefined,
  thread: Thread | null | undefined,
  { exactCount, through }: ReplyEvidence
): ThreadBundleEvidence | undefined => {
  if (exactCount === undefined) return undefined;
  const wire = thread?.serverThreadSummary;
  const latest = root && getSummaryLatestEvent(root.event);
  // Wire is a fresh observation, not an unsigned blob merged from saved-sync and cache copies.
  // On cold reopen the confirmed checkpoint supplies the same veto without an SDK thread.
  const ts = through?.ts ?? (exactCount === 0 ? 0 : undefined);
  const cached =
    ts === undefined || (latest?.origin_server_ts ?? 0) <= ts
      ? getRootThreadBundle(root)
      : undefined;
  // Only confirmed evidence can authorize participation, not a partially merged root bundle.
  const bundle = wire ?? cached;
  return {
    bundle: {
      ...(exactCount !== 0 && isRecord(bundle) && bundle),
      current_user_participated: through?.viewerParticipated,
    },
    through: ts,
    sdkReply: exactCount === 0 ? undefined : getThreadSummaryReplyThrough(thread, ts),
  };
};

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
  heldRoot: MatrixEvent | undefined,
  evidence: ReplyEvidence,
  cached: AllThreadsFact | undefined,
  local: AllThreadsLocalEvents | undefined,
  thread: Thread | null | undefined,
  selection?: ThreadBundleEvidence
) => {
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
    const summary = selection ? selection.sdkReply : getThreadSummaryReply(thread);
    const bundle = getBundledThreadPreviews(room, heldRoot, selection).reply;
    if (summary && isVisibleThreadReplyEvent(summary, room)) visible.push(summary);
    if (bundle) visible.push(bundle);
  }
  const attributed = !involvedReply
    ? visible.findLast((event) =>
        hasAgentPostForUser({ room, thread: undefined, userId, visibleReplies: [event] })
      )
    : undefined;
  const source = involvedReply ?? attributed;
  const eventId = source?.getId();
  const replyParticipation = eventId
    ? { eventId, agentId: attributed?.getSender(), senderId: source?.getSender() }
    : missingReplyParticipation(room, cached, evidence, local?.reply);
  return {
    // Root and reply evidence expire independently. A readable root can disprove an old mention.
    involved: knownRoot ? isUserInvolvedInThread(rootInput) : (saved?.involved ?? false),
    forUser: knownRoot ? hasAgentPostForUser(rootInput) : (saved?.forUser ?? false),
    replyParticipation,
  };
};

export function checkpointFact(
  room: Room,
  entry: CrossRoomThreadIndexEntry,
  indexed: boolean,
  cached?: AllThreadsFact,
  projection?: CheckpointProjection,
  evidence = projection?.evidence ??
    replyEvidence(room.getThread(entry.threadRootId), entry, cached)
): AllThreadsFact {
  const id = entry.threadRootId;
  const root = getThreadRootCandidate(room, id) ?? getThreadListRoot(room, id);
  const displayed = projection?.entry ?? entry;
  const { presentation: p, status } = displayed.threadRecord;
  const local = projection?.local;
  const selected = projection?.entry?.threadBundle;
  const thread = room.getThread(id);
  const encrypted =
    room.hasEncryptionStateEvent() ||
    root?.isEncrypted() ||
    local?.root?.isEncrypted() ||
    local?.title?.isEncrypted() ||
    p.replySource?.encrypted;
  const { complete, exactCount, through, fallbackReply, superseded } = evidence;
  const saved = cached?.presentation;
  const hasReplies = exactCount !== 0;
  const title = p.summaryInfo;
  const reply = presentationReply(p);
  const pointer: AllThreadsFact = {
    id,
    indexed,
    activity: displayed.lastActivityTs,
    rootEdit: p.rootEdit,
    titleId: title?.eventId,
    titleTs: title?.eventTs,
    titleEditId: title?.replacingEventId,
    confirmedCount: exactCount !== undefined ? (through ?? true) : undefined,
    replyCount: exactCount ?? status.replyCount,
    senderId: displayed.rootSenderId ?? cached?.senderId,
    rootTs: displayed.rootTs ?? cached?.rootTs,
    unread: displayed.isUnread,
  };
  if (encrypted) {
    const { senderId, unread } = pointer;
    const candidateReply = reply.replyId
      ? reply
      : { replyId: fallbackReply?.eventId, replyTs: fallbackReply?.ts };
    const chosenReply =
      !superseded && keepsReply(cached, candidateReply, local?.reply) ? cached : candidateReply;
    const titleTs =
      cached?.titleTs ?? (local?.title && getThreadSummaryEventInfo(local.title)?.eventTs);
    const keepTitle =
      (indexed || !cached?.indexed) &&
      keepsPointer(
        cached?.titleId,
        titleTs,
        title?.eventId,
        title?.eventTs,
        (title?.eventTs ?? 0) - (titleTs ?? 0)
      );
    const oldRootEdit = cached?.rootEdit;
    const showReply = hasReplies && chosenReply?.replyId !== title?.eventId;
    // The sender and direct thread relation are visible on the encrypted envelope. Never copy
    // `isInvolved` or `isForUser` here: either can depend on a decrypted mention or agent relay.
    const ownReply = (event?: MatrixEvent) => ownEncryptedReplyId(room, id, event);
    const ownReplyId =
      senderId === room.myUserId || exactCount === 0
        ? undefined
        : (getPreferredVisibleThreadReplyEvents(thread).findLast(ownReply)?.getId() ??
          (!complete
            ? ownReply(selected ? selected.sdkReply : getThreadSummaryReply(thread))
            : undefined) ??
          ownReply(local?.reply) ??
          (evidence.keepOwnReply ? cached?.ownReplyId : undefined));
    const unreadReply = thread && getUnreadThreadReply(thread, room.myUserId);
    return {
      ...pointer,
      replyId: showReply ? chosenReply?.replyId : undefined,
      ownReplyId,
      replyTs: showReply ? chosenReply?.replyTs : undefined,
      titleId: keepTitle ? cached?.titleId : title?.eventId,
      titleTs: keepTitle ? cached?.titleTs : title?.eventTs,
      rootEdit: compareReplacementRevision(p.rootEdit, oldRootEdit) < 0 ? oldRootEdit : p.rootEdit,
      replyEdit: showReply ? chosenReply?.replyEdit : undefined,
      titleEditId: keepTitle ? cached?.titleEditId : title?.replacingEventId,
      replyCount:
        root || !indexed || exactCount !== undefined || cached?.replyCount !== undefined
          ? pointer.replyCount
          : undefined,
      unread: senderId ? unread : undefined,
      unreadReplyTs: unread
        ? ((unreadReply &&
            getThreadReplyActivityTs(unreadReply, getFinishingEdit(unreadReply, thread))) ??
          (!superseded ? cached?.unreadReplyTs : undefined))
        : undefined,
    };
  }
  const heldRoot = projection?.staleRoot ? undefined : preferCheckpointEvent(root, local?.root);
  const participation = plaintextParticipation(
    room,
    heldRoot,
    evidence,
    cached,
    local,
    thread,
    selected
  );
  return {
    ...pointer,
    ...(hasReplies && reply),
    ownReplyId:
      participation.replyParticipation?.senderId === room.myUserId
        ? participation.replyParticipation?.eventId
        : undefined,
    presentation: {
      ...participation,
      latestSender: p.lastSenderId,
      people: p.peopleIds ?? [],
      participants: p.participantIds,
      title,
      root: p.rootPreviewText,
      preview: hasReplies && reply.replyId ? p.latestReplyPreviewText : undefined,
      senderName:
        (p.lastSenderId ? getMemberDisplayName(room, p.lastSenderId) : undefined) ??
        (p.lastSenderId === saved?.latestSender ? saved?.senderName : undefined) ??
        p.lastSenderDisplayName,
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
  const gone = (id: string) => isKnownRedactedEventId(room, id);
  return (
    retainedFact: AllThreadsFact,
    live: CrossRoomThreadIndexEntry | undefined,
    detachedEvents: AllThreadsLocalEvents | undefined,
    previous?: ThreadReplyObservation
  ): CheckpointProjection => {
    const fact = scrubAllThreadsFact(retainedFact, gone);
    if (!fact || detachedEvents?.root?.isRedacted()) return { removed: true };
    const restored = scrubAllThreadsLocalEvents(detachedEvents, gone);
    const id = fact.id;
    const thread = room.getThread(id);
    const omissionProvesZero =
      !!live && fact.indexed && !hasCheckpointThreadEvidence(room, id, fact);
    // A live count already accounts for its redaction. The scrubbed count is only the fallback
    // when there is no previous live observation to reconcile against.
    const evidence = replyEvidence(
      thread,
      live,
      previous ? retainedFact : fact,
      previous,
      omissionProvesZero
    );
    const { complete, exactCount, decreased, superseded } = evidence;
    const listed = getThreadListRoot(room, id);
    const liveRoot = getThreadRootCandidate(room, id) ?? listed;
    const encrypted =
      room.hasEncryptionStateEvent() || liveRoot?.isEncrypted() || restored?.root?.isEncrypted();
    const permitted = (event: MatrixEvent | undefined) =>
      !encrypted || event?.isEncrypted() ? event : undefined;
    const localRoot = permitted(restored?.root);
    const root = preferCheckpointEvent(liveRoot, localRoot);
    if (root?.isRedacted() || isNestedThreadReplyEvent(root)) return { removed: true };
    if (
      !live &&
      (fact.indexed
        ? fullyListed && !listed && !complete
        : root &&
          !isUnreadableYet(root) &&
          !isZeroReplyStandaloneThreadRootEvent(root, undefined, room))
    )
      return { entry: live, removed: true };

    const saved = encrypted ? undefined : fact.presentation;
    const rootSender = root?.getSender() ?? live?.rootSenderId ?? fact.senderId;
    const rootTs = root?.getTs() ?? live?.rootTs ?? fact.rootTs;
    if (!saved && (!rootSender || (fact.unread === undefined && !live && !root)))
      return { entry: live, evidence };

    const current = live?.threadRecord.presentation;
    const cachedReply = !superseded ? permitted(restored?.reply) : undefined;
    const threadBundle = threadBundleForCheckpoint(root, thread, evidence);
    const summaryReply = threadBundle ? threadBundle.sdkReply : getThreadSummaryReply(thread);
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
        (threadBundle?.through === undefined || event.getTs() <= threadBundle.through) &&
        (!superseded || event.getId() !== fact.replyId) &&
        (!complete || !!thread?.findEventById(event.getId()!))
    );
    const retained = evidence.keepPeople ? saved : undefined;
    // Identity and removal still come from the root; content needs its applied revision.
    const expected = saved && fact.rootEdit;
    const applied =
      expected && root && getReplacementRevision(root.getSender(), root.replacingEvent()?.event);
    const staleRoot = compareReplacementRevision(expected, applied) > 0;
    const missingRoot = staleRoot || !root || isUnreadableYet(root);
    const replyParticipation = saved && missingReplyParticipation(room, fact, evidence, detached);
    const hasLiveRoot =
      !!live &&
      !!liveRoot &&
      !isUnreadableYet(liveRoot) &&
      root === liveRoot &&
      compareReplacementRevision(current?.rootEdit, fact.rootEdit) >= 0;
    const hasLiveReply =
      superseded ||
      (current?.latestReplyTs !== undefined &&
        !keepsReply(fact, presentationReply(current), cachedReply) &&
        current.latestReplyTs >= (fact.unreadReplyTs ?? 0));
    const read = () => {
      if (
        rootSender !== userId &&
        (rootTs ?? Infinity) > mainReadTs &&
        !isSeenThreadRoot(userId, room.roomId, id)
      )
        return false;
      const replyReadTs = thread
        ? contextReceiptReadTs(room, userId, thread, receipts)
        : checkpointThreadReadTs(room, userId, id, unthreadedReadTs, receipts);
      return (fact.unreadReplyTs ?? fact.replyTs ?? -Infinity) <= (replyReadTs ?? -Infinity);
    };
    const unread =
      (hasLiveRoot && (!fact.indexed || complete || hasLiveReply)) ||
      (live?.isUnread && live.lastActivityTs > fact.activity)
        ? live?.isUnread
        : !read() && fact.unread;

    const localTitle = omissionProvesZero ? undefined : permitted(restored?.title);
    const detachedRoot = root !== liveRoot ? localRoot : undefined;
    const local =
      detachedRoot || detached || localTitle || waiting?.length
        ? { root: detachedRoot, reply: detached, title: localTitle, waiting }
        : undefined;
    const summaryInfo = pickLatestThreadSummaryInfo(
      current?.summaryInfo,
      omissionProvesZero ? undefined : saved?.title,
      localTitle && getThreadSummaryEventInfo(localTitle)
    );
    const ownReply =
      encrypted && userId === room.myUserId && evidence.keepOwnReply && !!fact.ownReplyId;
    const involved =
      (missingRoot && saved?.involved) ||
      (!!replyParticipation && !replyParticipation.agentId) ||
      ownReply;
    const forUser =
      (missingRoot && saved?.forUser && isTrustedMindroomAgent(rootSender, userId, room)) ||
      !!replyParticipation?.agentId ||
      (fact.senderId !== userId && retained?.people.includes(userId));
    const entry = buildCrossRoomThreadIndexEntry({
      room,
      threadRootId: id,
      threadRootEvent: staleRoot ? null : (root ?? null),
      currentUserId: userId,
      summaryInfo,
      ...snapshot(id),
      evidence: {
        rootSender,
        rootTs,
        unread,
        exactReplyCount: exactCount,
        replyCount: fact.replyCount,
        indexed: fact.indexed && !omissionProvesZero,
        activity: decreased ? undefined : fact.activity,
        involved,
        forUser,
        people: ownReply ? [userId] : retained?.people,
        participants: retained?.participants,
        preview: {
          threadBundle,
          root: saved && { text: saved.root, edit: fact.rootEdit },
          detachedReply: detached,
          reply:
            !superseded && saved?.preview && fact.replyId
              ? {
                  text: saved.preview,
                  ts: fact.replyTs,
                  senderId: saved.latestSender,
                  source: { eventId: fact.replyId, edit: fact.replyEdit, encrypted: false },
                }
              : undefined,
          sender: saved?.latestSender
            ? { id: saved.latestSender, name: saved.senderName }
            : undefined,
        },
      },
    })!;
    // Signals cache also serves live-only consumers; don't alias a live generation.
    return {
      entry: { ...entry, generation: -(live?.generation ?? 0) - 1, threadBundle },
      local,
      evidence,
      staleRoot,
    };
  };
};
