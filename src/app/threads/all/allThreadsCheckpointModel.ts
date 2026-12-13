import { Direction, RelationType, type MatrixEvent, type Room, type Thread } from 'matrix-js-sdk';
import {
  compareReplacementRevision,
  getReplacementRevision,
  isKnownRedactedEventId,
} from '../../matrix/eventRevision';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getSummaryLatestEvent } from '../../event-store/cache/cachedThreadSummary';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { isRecord } from '../../lib/isRecord';
import { getMainTimelineReadTs, isMainTimelineMessageUnread } from '../../matrix/mainTimelineRead';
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
import {
  scrubAllThreadsLocalEvents,
  type AllThreadsLocalEvents,
  type AllThreadsRow,
} from './allThreadsRoomSnapshot';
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

const replyEvidence = (
  thread: Thread | null | undefined,
  visible: MatrixEvent[],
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
  const confirmed = complete ? visible.filter((event) => event.status === null) : undefined;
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
  next?: AllThreadsRow;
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

// Keep a specific source for reply involvement. A readable root can independently disprove
// a saved mention, and redacting or untrusting one reply must not remove other participants.
const plaintextReplySource = (
  room: Room,
  visible: MatrixEvent[],
  root: MatrixEvent | undefined,
  selection: ThreadBundleEvidence | undefined,
  summary: MatrixEvent | undefined,
  complete: boolean
) => {
  const input = { room, userId: room.myUserId, thread: undefined, bundledPreviews: {} };
  const direct = visible.findLast((event) =>
    isUserInvolvedInThread({ ...input, visibleReplies: [event] })
  );
  if (direct) return { eventId: direct.getId()!, senderId: direct.getSender() };
  if (!complete) {
    if (summary && isVisibleThreadReplyEvent(summary, room)) visible.push(summary);
    const bundle = getBundledThreadPreviews(room, root, selection).reply;
    if (bundle) visible.push(bundle);
  }
  const relay = visible.findLast((event) =>
    hasAgentPostForUser({ ...input, visibleReplies: [event] })
  );
  if (relay)
    return { eventId: relay.getId()!, senderId: relay.getSender(), agentId: relay.getSender() };
  return undefined;
};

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
  const now = Date.now();
  return (
    retainedFact: AllThreadsFact | undefined,
    live?: CrossRoomThreadIndexEntry,
    detachedEvents?: AllThreadsLocalEvents,
    previous?: ThreadReplyObservation
  ): CheckpointProjection => {
    const id = retainedFact?.id ?? live?.threadRootId;
    const fact = retainedFact && scrubAllThreadsFact(retainedFact, gone);
    if (!id || (retainedFact ? !fact : gone(id)) || detachedEvents?.root?.isRedacted())
      return { removed: true };
    const restored = scrubAllThreadsLocalEvents(detachedEvents, gone);
    const thread = room.getThread(id);
    const visible = getPreferredVisibleThreadReplyEvents(thread);
    const indexed = live ? hasCheckpointThreadEvidence(room, id, fact) : !!fact?.indexed;
    const omissionProvesZero = !!fact?.indexed && !indexed;
    // A live count already accounts for its redaction. The scrubbed count is only the fallback
    // when there is no previous live observation to reconcile against.
    const evidence = replyEvidence(
      thread,
      visible,
      live,
      previous ? retainedFact : fact,
      previous,
      omissionProvesZero
    );
    const { complete, exactCount, decreased, superseded } = evidence;
    const listed = getThreadListRoot(room, id);
    const liveRoot = getThreadRootCandidate(room, id, thread) ?? listed;
    const encrypted =
      room.hasEncryptionStateEvent() || liveRoot?.isEncrypted() || restored?.root?.isEncrypted();
    const permitted = (event: MatrixEvent | undefined) =>
      !encrypted || event?.isEncrypted() ? event : undefined;
    const localRoot = permitted(restored?.root);
    const root = preferCheckpointEvent(liveRoot, localRoot);
    if (root?.isRedacted() || isNestedThreadReplyEvent(root)) return { removed: true };
    if (
      !live &&
      (indexed
        ? fullyListed && !listed && !complete
        : root &&
          !isUnreadableYet(root) &&
          !isZeroReplyStandaloneThreadRootEvent(root, undefined, room))
    )
      return { removed: true };

    const saved = encrypted ? undefined : fact?.presentation;
    const rootSender = root?.getSender() ?? live?.rootSenderId ?? fact?.senderId;
    const rootTs = root?.getTs() ?? live?.rootTs ?? fact?.rootTs;
    if (!live && !saved && (!rootSender || (fact?.unread === undefined && !root))) return {};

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
        (!superseded || event.getId() !== fact?.replyId) &&
        (!complete || !!thread?.findEventById(event.getId()!))
    );
    const retained = evidence.keepPeople ? saved : undefined;
    // A partial list can rediscover just the file and a later reply. A complete or reduced
    // history must still fold the caption itself to keep it.
    const rootPreview = saved?.caption && !current?.captionSource ? retained : saved;
    // Identity and removal still come from the root; content needs its applied revision.
    const expected = saved && fact?.rootEdit;
    const applied =
      expected && root && getReplacementRevision(root.getSender(), root.replacingEvent()?.event);
    const staleRoot = compareReplacementRevision(expected, applied) > 0;
    const missingRoot = staleRoot || !root || isUnreadableYet(root);
    const source = saved?.replyParticipation;
    const replyParticipation =
      source &&
      !complete &&
      exactCount !== 0 &&
      (!decreased || source.eventId === evidence.replyId) &&
      source.eventId !== detached?.getId() &&
      !thread?.findEventById(source.eventId) &&
      (!source.agentId || isTrustedMindroomAgent(source.agentId, room.myUserId, room))
        ? source
        : undefined;
    const hasLiveRoot =
      !!live &&
      !!liveRoot &&
      !isUnreadableYet(liveRoot) &&
      root === liveRoot &&
      compareReplacementRevision(current?.rootEdit, fact?.rootEdit) >= 0;
    const rootUnread = hasLiveRoot
      ? live.isUnread && isMainTimelineMessageUnread(room, liveRoot, userId, mainReadTs)
      : (fact?.unread ?? live?.isUnread) &&
        rootSender !== userId &&
        (rootTs ?? Infinity) > mainReadTs &&
        !isSeenThreadRoot(userId, room.roomId, id);

    // An approval can be newer than the text preview. Select its source once for display and save.
    const latest =
      live?.isUnread && thread && exactCount !== 0
        ? getUnreadThreadReply(thread, userId, receipts)
        : undefined;
    const eventId = latest?.getId();
    const observed =
      latest && eventId && !gone(eventId)
        ? {
            eventId,
            ts: getThreadReplyActivityTs(latest, getFinishingEdit(latest, thread ?? undefined)),
          }
        : undefined;
    const previousUnread = fact?.unreadReply;
    let unreadReply = observed;
    if (
      previousUnread &&
      previousUnread.eventId !== current?.summaryInfo?.eventId &&
      !complete &&
      exactCount !== 0 &&
      (!decreased || previousUnread.eventId === evidence.replyId) &&
      keepsPointer(previousUnread.eventId, previousUnread.ts, observed?.eventId, observed?.ts)
    ) {
      const replyReadTs = thread
        ? contextReceiptReadTs(room, userId, thread, receipts)
        : checkpointThreadReadTs(room, userId, id, unthreadedReadTs, receipts, detached);
      unreadReply = previousUnread.ts > (replyReadTs ?? -Infinity) ? previousUnread : undefined;
    }
    const unread = !!unreadReply || rootUnread;

    const localTitle = omissionProvesZero ? undefined : permitted(restored?.title);
    const detachedRoot = root !== liveRoot ? localRoot : undefined;
    const local =
      detachedRoot || detached || localTitle || waiting?.length
        ? { root: detachedRoot, reply: detached, title: localTitle, waiting }
        : undefined;
    const localSummary = localTitle && getThreadSummaryEventInfo(localTitle);
    const summaryInfo = pickLatestThreadSummaryInfo(
      current?.summaryInfo,
      omissionProvesZero ? undefined : saved?.title,
      localSummary
    );
    const ownReply =
      encrypted && userId === room.myUserId && evidence.keepOwnReply && !!fact?.ownReplyId;
    const involved =
      (missingRoot && saved?.involved) ||
      (!!replyParticipation && !replyParticipation.agentId) ||
      ownReply;
    const forUser =
      (missingRoot && saved?.forUser && isTrustedMindroomAgent(rootSender, userId, room)) ||
      !!replyParticipation?.agentId ||
      (fact?.senderId !== userId && retained?.people.includes(userId));
    // Keep an ordinary new live entry as-is, unless confirmed replies already supersede it.
    let entry = live;
    if (fact || exactCount !== undefined) {
      const projected = buildCrossRoomThreadIndexEntry({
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
          replyCount: fact?.replyCount,
          foldedAttachmentReplies: retained?.foldedAttachmentReplies,
          indexed,
          activity: decreased ? undefined : fact?.activity,
          involved,
          forUser,
          people: ownReply ? [userId] : retained?.people,
          participants: retained?.participants,
          preview: {
            threadBundle,
            root: rootPreview && {
              text: rootPreview.root,
              edit: fact?.rootEdit,
              caption: rootPreview.caption && { ...rootPreview.caption, encrypted: false },
            },
            detachedReply: detached,
            reply:
              !superseded && saved?.preview && fact?.replyId
                ? {
                    text: saved.preview,
                    ts: fact?.replyTs,
                    senderId: saved.latestSender,
                    source: { eventId: fact?.replyId, edit: fact?.replyEdit, encrypted: false },
                  }
                : undefined,
            sender: saved?.latestSender
              ? { id: saved.latestSender, name: saved.senderName }
              : undefined,
          },
        },
      })!;
      // Signals also serve live-only consumers; don't alias a live generation.
      entry = { ...projected, generation: -(live?.generation ?? 0) - 1, threadBundle };
    }
    if (!live || !entry || !id.startsWith('$')) return { entry, local };

    const { presentation: p, status, foldedAttachmentReplies } = entry.threadRecord;
    const pointersOnly =
      encrypted ||
      localTitle?.isEncrypted() ||
      p.replySource?.encrypted ||
      p.captionSource?.encrypted;
    const title = p.summaryInfo;
    const keepTitle =
      pointersOnly &&
      !omissionProvesZero &&
      keepsPointer(
        fact?.titleId,
        fact?.titleTs ?? localSummary?.eventTs,
        title?.eventId,
        title?.eventTs
      );
    const candidate =
      p.replySource || !pointersOnly
        ? presentationReply(p)
        : { replyId: evidence.fallbackReply?.eventId, replyTs: evidence.fallbackReply?.ts };
    const reply =
      pointersOnly && !superseded && keepsReply(fact, candidate, detached) ? fact : candidate;
    const showReply = exactCount !== 0 && reply?.replyId !== title?.eventId;
    const next: AllThreadsFact = {
      id,
      indexed,
      activity: entry.lastActivityTs,
      senderId: entry.rootSenderId ?? rootSender,
      rootTs: entry.rootTs ?? rootTs,
      unread: !pointersOnly || rootSender ? !!rootUnread : undefined,
      unreadReply: !pointersOnly || rootSender ? unreadReply : undefined,
      rootEdit:
        pointersOnly && compareReplacementRevision(p.rootEdit, fact?.rootEdit) < 0
          ? fact?.rootEdit
          : p.rootEdit,
      titleId: keepTitle ? fact?.titleId : title?.eventId,
      titleTs: keepTitle ? fact?.titleTs : title?.eventTs,
      titleEditId: keepTitle ? fact?.titleEditId : title?.replacingEventId,
      replyId: showReply ? reply?.replyId : undefined,
      replyTs: showReply ? reply?.replyTs : undefined,
      replyEdit: showReply ? reply?.replyEdit : undefined,
      confirmedCount: exactCount !== undefined ? (evidence.through ?? true) : undefined,
      replyCount:
        exactCount ??
        (!pointersOnly || liveRoot || !indexed || fact?.replyCount !== undefined
          ? status.replyCount
          : undefined),
    };
    if (pointersOnly) {
      // Only a wire sender and direct relation can prove authorship, never a decrypted mention.
      if (next.senderId !== room.myUserId && exactCount !== 0) {
        const own = (event?: MatrixEvent) => ownEncryptedReplyId(room, id, event);
        next.ownReplyId =
          visible.findLast(own)?.getId() ??
          (!complete ? own(summaryReply) : undefined) ??
          own(detached) ??
          (evidence.keepOwnReply ? fact?.ownReplyId : undefined);
      }
    } else {
      const rootEvent = missingRoot ? undefined : root;
      const input = {
        room,
        userId,
        rootEvent,
        thread: undefined,
        visibleReplies: [],
        bundledPreviews: {},
      };
      const proof =
        plaintextReplySource(
          room,
          withDetachedReply(visible, detached),
          rootEvent,
          threadBundle,
          summaryReply,
          complete
        ) ?? replyParticipation;
      if (proof?.senderId === room.myUserId) next.ownReplyId = proof.eventId;
      next.presentation = {
        involved: rootEvent ? isUserInvolvedInThread(input) : (saved?.involved ?? false),
        forUser: rootEvent ? hasAgentPostForUser(input) : (saved?.forUser ?? false),
        replyParticipation: proof,
        latestSender: p.lastSenderId,
        people: p.peopleIds ?? [],
        participants: p.participantIds,
        title,
        root: p.rootPreviewText,
        caption: p.captionSource && {
          eventId: p.captionSource.eventId,
          edit: p.captionSource.edit,
        },
        foldedAttachmentReplies:
          foldedAttachmentReplies &&
          !root?.replacingEvent()?.isEncrypted() &&
          !visible.some((event) => event.isEncrypted() || event.replacingEvent()?.isEncrypted())
            ? foldedAttachmentReplies
            : undefined,
        preview: next.replyId ? p.latestReplyPreviewText : undefined,
        senderName:
          (p.lastSenderId ? getMemberDisplayName(room, p.lastSenderId) : undefined) ??
          (p.lastSenderId === saved?.latestSender ? saved?.senderName : undefined) ??
          p.lastSenderDisplayName,
      };
    }
    const signals =
      (local || thread) &&
      getThreadSignalsReader(room.client).read(room, entry, userId, now, local);
    const waitingIds = new Set<string>();
    if (signals?.pendingQuestion) waitingIds.add(signals.pendingQuestion.eventId);
    if (signals?.pendingApproval) waitingIds.add(signals.pendingApproval.eventId);
    if (evidence.keepPeople) {
      for (const id of fact?.waitingIds ?? []) {
        const event = thread?.findEventById(id);
        if ((!event || isUnreadableYet(event)) && !waiting?.some((event) => event.getId() === id))
          waitingIds.add(id);
      }
    }
    if (waitingIds.size) next.waitingIds = [...waitingIds].slice(0, 2);
    const valid = scrubAllThreadsFact(next, gone);
    if (!valid) return { removed: true };
    return {
      entry,
      local,
      next: {
        fact: fact && arePlainValuesEqual(fact, valid) ? fact : valid,
        // Never reintroduce a displaced preview through a still-held waiting event.
        local:
          superseded &&
          (restored?.reply || restored?.waiting?.length || (omissionProvesZero && restored?.title))
            ? { ...restored, reply: detached, waiting, title: localTitle }
            : restored,
        replies: evidence.observation,
      },
    };
  };
};
