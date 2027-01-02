import {
  Direction,
  RelationType,
  type IThreadBundledRelationship,
  type MatrixEvent,
  type Room,
  type Thread,
} from 'matrix-js-sdk';
import { compareReplacementRevision, isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getSerializedReplacementEventId } from '../../matrix/editEvent';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getSummaryLatestEvent } from '../../event-store/cache/cachedThreadSummary';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { isRecord } from '../../lib/isRecord';
import { getMainTimelineReadTs, isMainTimelineMessageUnread } from '../../matrix/mainTimelineRead';
import {
  exactThreadReceiptState,
  isAfterThreadReceipt,
  type RoomReceiptLookup,
} from '../../matrix/receiptReadTs';
import { getMemberDisplayName } from '../../matrix/room';
import { ORIGINAL_SENDER_KEY } from '../../matrix/protocol/originalSender';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import {
  getThreadSummaryEventInfo,
  isThreadSummaryEvent,
  pickLatestThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import {
  getThreadSummaryReply,
  getThreadSummaryReplyThrough,
} from '../../matrix/client/unopenedThreadEdits';
import {
  resolveThreadRevision,
  type ThreadRevision,
  type ThreadSource,
} from '../../event-store/threads/threadRevision';
import { hasCheckpointThreadEvidence } from './allThreadsCheckpointWindow';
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
import { findInvolvedReply } from '../../event-store/threads/threadInvolvement';
import {
  getBundledThreadPreviews,
  getRootThreadBundle,
  type ThreadBundleEvidence,
} from '../../event-store/threads/threadBundledPreviews';
import {
  latestThreadReplyPoint,
  reconcileThreadReplyCount,
  listedThreadReplyBoundary,
  threadReplyPoint,
  type ThreadReplyObservation,
} from '../../matrix/client/threadReplyCounts';
import { hasNoKnownReplies } from '../../event-store/threads/roomStandaloneRoots';
import { resolveThreadRootRevision } from '../../event-store/threads/threadRecord';
import { getRoomThreadSchedules } from '../../event-store/threads/threadScheduledStatus';
import {
  getPreferredVisibleThreadReplyEvents,
  getThreadRootCandidate,
  hasLoadedEveryThreadReply,
  isVisibleThreadReplyEvent,
} from '../../event-store/threads/threadUtils';
import {
  isReplyUnread,
  getUnreadThreadReply,
  getThreadListRoot,
  isListedThread,
  cameFromOlderThreadList,
} from '../../event-store/threads/roomThreadList';
import {
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { resolveThreadPresentationSources } from '../../event-store/threads/threadPresentation';
import { collectThreadPeopleIds } from '../../event-store/threads/threadPeopleFilter';
import {
  getBundledThreadLatestEventTs,
  getThreadEventActivityTs,
} from '../../event-store/threads/useThreadLastActivityTs';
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
  local?: LocalThreadSignalEvents;
  removed?: true;
  next?: AllThreadsRow;
  waitsUntil?: number | undefined;
};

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

const unreadPoint = (eventId: string, event: MatrixEvent, thread: Thread | null) => ({
  eventId,
  ts: getThreadReplyActivityTs(event, getFinishingEdit(event, thread ?? undefined)),
});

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
  selected: ThreadRevision | undefined,
  summary: MatrixEvent | undefined,
  bundle: MatrixEvent | undefined,
  retained?: NonNullable<AllThreadsFact['presentation']>['replyParticipation']
) => {
  const direct = findInvolvedReply(visible, room.myUserId, selected);
  if (direct) return direct;
  if (retained && !retained.agentId) return retained;
  const relays = [...visible, selected?.event, summary, bundle].filter(
    (event): event is MatrixEvent =>
      !!event &&
      isVisibleThreadReplyEvent(event, room) &&
      !isThreadSummaryEvent(event) &&
      event.getOriginalContent()?.[ORIGINAL_SENDER_KEY] === room.myUserId
  );
  // Keep a claim for future roster changes, but never displace trusted proof
  // with an untrusted sender. Projection checks current trust again on every read.
  const trusted = relays.findLast((event) =>
    isTrustedMindroomAgent(event.getSender(), room.myUserId, room)
  );
  if (!trusted && retained) return retained;
  const relay = trusted ?? relays.at(-1);
  if (relay)
    return { eventId: relay.getId()!, senderId: relay.getSender(), agentId: relay.getSender() };
  return undefined;
};

/** A first listing can promote a root-only discovery. Repeated listings are not
 * updates to a stored thread: the room may have learned more from sync since. */
export const promoteDiscovery = (before: AllThreadsFact | undefined, next: AllThreadsFact) => {
  if (!before) return next;
  if (
    !next.indexed ||
    before.indexed ||
    before.confirmedCount ||
    before.replyCount !== 0 ||
    before.replyId ||
    before.titleId ||
    before.senderId !== next.senderId
  )
    return undefined;
  if (compareReplacementRevision(before.rootEdit, next.rootEdit) <= 0) return next;
  const saved = before.presentation;
  return {
    ...next,
    rootEdit: before.rootEdit,
    activity: Math.max(before.activity, next.activity),
    presentation: saved &&
      next.presentation && {
        ...next.presentation,
        root: saved.root,
        mentionsViewer: saved.mentionsViewer,
        originalSenderIsViewer: saved.originalSenderIsViewer,
      },
  };
};

/** A discovery is not a card. The SDK can merge older unsigned data into a mapped
 * root and restore a cached tail into its thread. Read neither as a server reply. */
export const createThreadDiscoveryReader = (room: Room) => {
  const userId = room.myUserId;
  const receipts: RoomReceiptLookup = { room, targets: new Map() };
  const readTs = getMainTimelineReadTs(room, userId, receipts);
  return (
    event: MatrixEvent | undefined,
    thread: Thread | null,
    summary: IThreadBundledRelationship | undefined = thread?.serverThreadSummary
  ): AllThreadsFact | undefined => {
    if (!event) return undefined;
    const id = event.getId();
    // Opening a standalone can create an empty SDK thread without discovering any replies.
    const wire = summary?.count === 0 ? undefined : summary;
    if (
      !id?.startsWith('$') ||
      event.status ||
      event.isRedacted() ||
      event.getRoomId() !== room.roomId ||
      isNestedThreadReplyEvent(event) ||
      isKnownRedactedEventId(room, id) ||
      (wire
        ? wire.count < 0 || !Number.isSafeInteger(wire.count)
        : !hasNoKnownReplies(room, thread, event))
    )
      return undefined;
    const bundledPreviews = getBundledThreadPreviews(room, event, { bundle: wire });
    const {
      root,
      reply,
      summaryInfo: title,
    } = resolveThreadPresentationSources({
      room,
      threadRootId: id,
      rootEvent: event,
      bundledPreviews,
    });
    const latest = wire && listedThreadReplyBoundary(room, wire);
    const senderId = event.getSender();
    const participated = !!latest?.eventId && wire?.current_user_participated === true;
    const fact: AllThreadsFact = {
      id,
      indexed: !!wire,
      senderId,
      rootTs: event.getTs(),
      rootEdit: root?.edit,
      activity: Math.max(
        getThreadEventActivityTs(event, room) ?? event.getTs(),
        latest?.eventId ? (getBundledThreadLatestEventTs(wire, room) ?? 0) : 0
      ),
      unread: isMainTimelineMessageUnread(room, event, userId, readTs),
      replyCount: wire?.count ?? 0,
      confirmedCount: latest && { ...latest, viewerParticipated: participated || undefined },
      titleId: title?.eventId,
      titleTs: title?.eventTs,
      titleEditId: title?.replacingEventId,
      replyId: reply?.eventId,
      replyTs: reply?.ts,
      replyEdit: reply?.edit,
    };
    if (
      room.hasEncryptionStateEvent() ||
      event.isEncrypted() ||
      root?.encrypted ||
      reply?.encrypted
    ) {
      if (!latest?.eventId || reply) return fact;
      fact.replyId = latest.eventId;
      fact.replyTs = latest.ts;
      const raw = wire?.latest_event;
      const relation = raw?.content?.['m.relates_to'];
      const unread = thread && getUnreadThreadReply(thread, userId, receipts);
      if (
        unread &&
        !unread.status &&
        unread.getId() === latest.eventId &&
        unread.getTs() === latest.ts &&
        raw?.sender &&
        raw.sender === unread.getSender() &&
        raw.type === unread.getWireType() &&
        (raw.room_id === undefined || raw.room_id === room.roomId) &&
        relation?.rel_type === RelationType.Thread &&
        relation.event_id === id
      )
        fact.unreadReply = unreadPoint(latest.eventId, unread, thread);
      return fact;
    }
    const detached = bundledPreviews.reply;
    if (
      thread &&
      detached &&
      reply?.ts !== undefined &&
      isReplyUnread(thread, userId, detached, undefined, receipts, detached)
    )
      fact.unreadReply = { eventId: reply.eventId, ts: reply.ts };
    const proof = plaintextReplySource(room, [], reply && { source: reply }, undefined, detached);
    if (proof?.senderId === userId) fact.ownReplyId = proof.eventId;
    fact.presentation = {
      root: root?.text,
      preview: reply?.text,
      title,
      mentionsViewer: root?.mentionsViewer ?? false,
      originalSenderIsViewer: event.getOriginalContent()?.[ORIGINAL_SENDER_KEY] === userId,
      replyParticipation: proof,
      latestSender: reply?.senderId,
      senderName: reply?.senderId && getMemberDisplayName(room, reply.senderId),
      people: collectThreadPeopleIds(senderId, [
        reply?.senderId,
        participated ? userId : undefined,
      ]),
      participants: collectThreadPeopleIds(reply?.senderId, [senderId]),
    };
    return fact;
  };
};

const LISTING_FACT_KEYS = [
  'senderId',
  'rootTs',
  'rootEdit',
  'replyCount',
  'confirmedCount',
  'titleId',
  'titleTs',
  'titleEditId',
  'replyId',
  'replyTs',
  'replyEdit',
] as const;
const LISTING_PRESENTATION_KEYS = [
  'root',
  'preview',
  'title',
  'latestSender',
  'mentionsViewer',
  'originalSenderIsViewer',
] as const;

export const savedThreadMatchesListing = (saved?: AllThreadsFact, listed?: AllThreadsFact) => {
  const a = saved?.presentation;
  const b = listed?.presentation;
  return !!(
    saved?.indexed &&
    listed?.indexed &&
    a &&
    b &&
    !saved.waitingIds?.length &&
    !saved.unread &&
    !saved.unreadReply &&
    saved.activity >= listed.activity &&
    LISTING_FACT_KEYS.every((key) => arePlainValuesEqual(saved[key], listed[key])) &&
    LISTING_PRESENTATION_KEYS.every((key) => arePlainValuesEqual(a[key], b[key]))
  );
};

/** Add missing evidence to the ordinary cross-room record, before filtering or grouping. */
export const createCheckpointRoomReader = (
  room: Room,
  userId: string,
  snapshot = createCrossRoomThreadEntrySnapshot(room, getRoomThreadSchedules(room).statusMap),
  removed?: (id: string) => boolean
) => {
  const receipts: RoomReceiptLookup = { room, targets: new Map() };
  const mainReadTs = getMainTimelineReadTs(room, userId, receipts);
  const gone = (id: string) => removed?.(id) || isKnownRedactedEventId(room, id);
  const now = Date.now();
  return (
    retainedFact: AllThreadsFact | undefined,
    live?: CrossRoomThreadIndexEntry,
    detachedEvents?: AllThreadsLocalEvents,
    previous?: ThreadReplyObservation
  ): CheckpointProjection => {
    const id = retainedFact?.id ?? live?.threadRootId;
    const thread = id ? room.getThread(id) : null;
    if (id && thread && !live && cameFromOlderThreadList(thread))
      live = buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: id,
        currentUserId: userId,
        ...snapshot(id),
      });
    const record = live?.threadRecord;
    let missingRootEdit: string | undefined;
    let missingReplyEdit: string | undefined;
    // A wire listing can omit a saved edit whose redaction never arrived in sync.
    if (thread && retainedFact && cameFromOlderThreadList(thread)) {
      const root = thread.rootEvent;
      if (retainedFact.rootEdit && root && !getSerializedReplacementEventId(root))
        missingRootEdit = retainedFact.rootEdit.eventId;
      if (retainedFact.replyEdit) {
        const reply = getBundledThreadPreviews(room, root, {
          bundle: thread.serverThreadSummary,
        }).reply;
        if (
          reply &&
          reply.getId() === retainedFact.replyId &&
          !getSerializedReplacementEventId(reply)
        )
          missingReplyEdit = retainedFact.replyEdit.eventId;
      }
    }
    const stale =
      missingRootEdit || missingReplyEdit
        ? (id: string) => gone(id) || id === missingRootEdit || id === missingReplyEdit
        : gone;
    const fact = retainedFact && scrubAllThreadsFact(retainedFact, stale);
    if (!id || (retainedFact ? !fact : gone(id)) || detachedEvents?.root?.isRedacted())
      return { removed: true };
    const restored = scrubAllThreadsLocalEvents(detachedEvents, stale);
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
    const sdkRoot = getThreadRootCandidate(room, id, thread);
    const liveRoot = sdkRoot ?? listed;
    const encrypted =
      room.hasEncryptionStateEvent() || liveRoot?.isEncrypted() || restored?.root?.isEncrypted();
    const permitted = (event: MatrixEvent | undefined) =>
      !encrypted || event?.isEncrypted() ? event : undefined;
    const localRoot = permitted(restored?.root);
    const saved = encrypted ? undefined : fact?.presentation;
    const sender = (liveRoot ?? localRoot)?.getSender();
    const savedRoot =
      saved && (!sender || !fact?.senderId || sender === fact.senderId)
        ? {
            eventId: id,
            text: saved.caption ? undefined : saved.root,
            edit: fact?.rootEdit,
            senderId: fact?.senderId,
          }
        : undefined;
    const selectedRoot = resolveThreadRootRevision(room, id, localRoot, savedRoot);
    // An older live copy can still establish identity, not content or mentions.
    const root = selectedRoot?.event ?? liveRoot ?? localRoot;
    if (root?.isRedacted() || isNestedThreadReplyEvent(root)) return { removed: true };
    if (
      !record &&
      (indexed
        ? isListedThread(room, id) === false && !complete
        : root &&
          !isUnreadableYet(root) &&
          !isZeroReplyStandaloneThreadRootEvent(root, undefined, room))
    )
      return { removed: true };

    const rootSender = root?.getSender() ?? live?.rootSenderId ?? fact?.senderId;
    const rootTs = root?.getTs() ?? live?.rootTs ?? fact?.rootTs;
    if (!record && !saved && (!rootSender || (fact?.unread === undefined && !root))) return {};

    const current = record?.presentation;
    const cachedReply = !superseded ? permitted(restored?.reply) : undefined;
    const threadBundle = threadBundleForCheckpoint(root, thread, evidence);
    const summaryReply = threadBundle ? threadBundle.sdkReply : getThreadSummaryReply(thread);
    const savedReply =
      !superseded && fact?.replyId
        ? {
            eventId: fact.replyId,
            ts: fact.replyTs ?? cachedReply?.getTs(),
            edit: fact.replyEdit,
            text: saved?.preview,
            senderId: saved?.latestSender,
          }
        : undefined;
    const bundledPreviews = getBundledThreadPreviews(room, root, threadBundle);
    const bundle = complete ? undefined : bundledPreviews.reply;
    // A listing can revise the saved reply before either the timeline or viewport loads it.
    const retainedReply = saved && (savedReply?.text || savedReply?.edit) ? savedReply : undefined;
    // A handoff can advance the saved preview before the viewport replaces its older copy.
    const replyId = retainedReply?.eventId ?? cachedReply?.getId();
    const selectedReply = replyId
      ? resolveThreadRevision(
          room,
          replyId,
          [thread?.findEventById(replyId), summaryReply, cachedReply, bundle].filter(
            (event) => event && permitted(event) && isVisibleThreadReplyEvent(event, room)
          ),
          retainedReply,
          thread?.timelineSet
        )
      : undefined;
    const detached = cachedReply?.getId() === replyId ? selectedReply?.event : undefined;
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
    const caption =
      saved?.caption && (current?.captionSource || retained)
        ? { ...saved.caption, text: saved.root, senderId: rootSender }
        : undefined;
    const missingRoot = !selectedRoot?.event;
    const source = saved?.replyParticipation;
    const replyParticipation =
      source &&
      exactCount !== 0 &&
      (!decreased || source.eventId === evidence.replyId) &&
      (source.eventId === replyId
        ? !selectedReply?.event &&
          (source.agentId || selectedReply?.source.mentionsViewer !== false)
        : !complete && !thread?.findEventById(source.eventId))
        ? source
        : undefined;
    const hasLiveRoot = !!record && !!liveRoot && liveRoot === selectedRoot?.event;
    const rootUnread = hasLiveRoot
      ? record.status.isUnread && isMainTimelineMessageUnread(room, liveRoot, userId, mainReadTs)
      : (fact?.unread ?? record?.status.isUnread) &&
        rootSender !== userId &&
        (rootTs ?? Infinity) > mainReadTs &&
        !isSeenThreadRoot(userId, room.roomId, id);

    // An approval can be newer than the text preview. Select its source once for display and save.
    const latest =
      (live?.isUnread || detached) && thread && exactCount !== 0
        ? getUnreadThreadReply(thread, userId, receipts, detached)
        : undefined;
    const eventId = latest?.getId();
    let unreadReply =
      latest && eventId && !gone(eventId) ? unreadPoint(eventId, latest, thread) : undefined;
    const previousUnread = fact?.unreadReply;
    const keepPrevious =
      previousUnread &&
      previousUnread.eventId !== current?.summaryInfo?.eventId &&
      !complete &&
      exactCount !== 0 &&
      (!decreased || previousUnread.eventId === evidence.replyId) &&
      previousUnread.ts > (unreadReply?.ts ?? -Infinity);
    // Before SDK replay, a new finish advances saved activity; a correction only moves the edit.
    const savedReplyTs = fact?.replyId === replyId ? fact?.replyTs : undefined;
    const finish =
      detached && detached !== latest && getFinishingEdit(detached, thread ?? undefined);
    const checkFinish =
      detached &&
      finish &&
      finish.getTs() > Math.max(savedReplyTs ?? -Infinity, unreadReply?.ts ?? -Infinity) &&
      !isThreadSummaryEvent(detached) &&
      detached.getSender() !== userId;
    let provenRead = false;
    if (keepPrevious || checkFinish) {
      const knownEvents = [detached, finish || undefined];
      const state = exactThreadReceiptState(room, userId, id, {
        thread,
        lookup: receipts,
        knownEvents,
      });
      const readTs = state.readUpToTs ?? -Infinity;
      if (keepPrevious) unreadReply = previousUnread.ts > readTs ? previousUnread : undefined;
      if (
        checkFinish &&
        finish.getTs() > (unreadReply?.ts ?? -Infinity) &&
        isAfterThreadReceipt(state, detached, finish)
      )
        unreadReply = { eventId: detached.getId()!, ts: finish.getTs() };
      if (keepPrevious && !unreadReply) {
        // Display can use a local echo or a receipt's own time. Forgetting the reply needs an
        // acknowledged receipt whose target is known.
        const proven = exactThreadReceiptState(room, userId, id, {
          thread,
          lookup: receipts,
          knownEvents,
          includeUnresolvedUnthreaded: false,
          acknowledgedOnly: true,
        });
        provenRead = previousUnread.ts <= (proven.readUpToTs ?? -Infinity);
      }
    }
    const unread = !!unreadReply || rootUnread;

    const localTitle = omissionProvesZero ? undefined : permitted(restored?.title);
    // Only a non-live choice needs to accompany the card. Never retain the edit event.
    const detachedRoot =
      selectedRoot && selectedRoot.event !== sdkRoot
        ? { event: selectedRoot.event, content: selectedRoot.content, source: selectedRoot.source }
        : undefined;
    const replySource =
      selectedReply?.event || selectedReply?.source.mentionsViewer === undefined
        ? undefined
        : selectedReply.source;
    const local =
      detachedRoot || detached || replySource || localTitle || waiting?.length
        ? { root: detachedRoot, reply: detached, replySource, waiting }
        : undefined;
    const localSummary = localTitle && getThreadSummaryEventInfo(localTitle);
    const summaryInfo = pickLatestThreadSummaryInfo(
      current?.summaryInfo,
      omissionProvesZero ? undefined : saved?.title,
      localSummary
    );
    const ownReply =
      encrypted && userId === room.myUserId && evidence.keepOwnReply && !!fact?.ownReplyId;
    const rootMentions = selectedRoot?.source.mentionsViewer ?? saved?.mentionsViewer ?? false;
    const involved =
      rootMentions || (!!replyParticipation && !replyParticipation.agentId) || ownReply;
    const forUser =
      (missingRoot &&
        saved?.originalSenderIsViewer &&
        isTrustedMindroomAgent(rootSender, userId, room)) ||
      (!!replyParticipation?.agentId &&
        isTrustedMindroomAgent(replyParticipation.agentId, userId, room)) ||
      (fact?.senderId !== userId && retained?.people.includes(userId));
    // Keep an ordinary new live entry as-is, unless confirmed replies already supersede it.
    let entry = live;
    if (fact || exactCount !== undefined) {
      const projected = buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: id,
        threadRootEvent:
          !selectedRoot && root?.isDecryptionFailure() ? root : (selectedRoot?.event ?? null),
        currentUserId: userId,
        summaryInfo,
        bundledPreviews,
        ...snapshot(id),
        evidence: {
          rootSender,
          rootTs,
          unread,
          exactReplyCount: exactCount,
          replyCount: fact?.replyCount,
          indexed,
          activity: decreased ? undefined : fact?.activity,
          involved,
          forUser,
          people: ownReply ? [userId] : retained?.people,
          participants: retained?.participants,
          preview: {
            root: selectedRoot,
            caption,
            detachedCaption: caption ? permitted(restored?.caption) : undefined,
            reply: selectedReply,
            sender: saved?.latestSender
              ? { id: saved.latestSender, name: saved.senderName }
              : undefined,
          },
        },
      })!;
      // Signals also serve live-only consumers; don't alias a live generation.
      entry = { ...projected, generation: -(live?.generation ?? 0) - 1, threadBundle };
    }
    // Without live evidence the snapshot advances only the edited preview, not the row. The
    // exception is a reply proven read: that proof may leave with the detached copy.
    if (
      !live ||
      !entry ||
      !id.startsWith('$') ||
      record?.status.hasPendingSend ||
      record?.status.hasFailedSend
    )
      return retainedFact && provenRead
        ? {
            entry,
            local,
            // The saved count stays paired with the listing it already accounts for.
            next: {
              fact: { ...retainedFact, unreadReply: undefined },
              local: detachedEvents,
              replies: previous,
            },
          }
        : { entry, local };

    const { presentation: p, status } = entry.threadRecord;
    const pointersOnly =
      encrypted ||
      p.rootSource?.encrypted ||
      localTitle?.isEncrypted() ||
      selectedReply?.source.encrypted ||
      p.replySource?.encrypted ||
      p.captionSource?.encrypted;
    const title = p.summaryInfo;
    // Opaque pointers can outlive their keys. Plaintext uses the selected sources directly.
    const keepTitle =
      pointersOnly &&
      !omissionProvesZero &&
      fact?.titleId &&
      (!title?.eventId || (fact.titleTs ?? localSummary?.eventTs ?? 0) > (title.eventTs ?? 0));
    let reply: ThreadSource | undefined = p.replySource;
    if (pointersOnly) {
      const fallback = evidence.fallbackReply;
      if (!reply && fallback?.eventId) reply = { eventId: fallback.eventId, ts: fallback.ts };
      if (
        savedReply &&
        (!reply ||
          (reply.eventId === savedReply.eventId
            ? compareReplacementRevision(savedReply.edit, reply.edit) > 0
            : (savedReply.ts ?? 0) > (reply.ts ?? 0)))
      )
        reply = savedReply;
    }
    if (exactCount === 0 || reply?.eventId === title?.eventId) reply = undefined;
    const next: AllThreadsFact = {
      id,
      indexed,
      activity: entry.lastActivityTs,
      senderId: entry.rootSenderId ?? rootSender,
      rootTs: entry.rootTs ?? rootTs,
      unread: !pointersOnly || rootSender ? !!rootUnread : undefined,
      unreadReply: !pointersOnly || rootSender ? unreadReply : undefined,
      rootEdit:
        pointersOnly && compareReplacementRevision(p.rootSource?.edit, fact?.rootEdit) < 0
          ? fact?.rootEdit
          : p.rootSource?.edit,
      titleId: keepTitle ? fact?.titleId : title?.eventId,
      titleTs: keepTitle ? fact?.titleTs : title?.eventTs,
      titleEditId: keepTitle ? fact?.titleEditId : title?.replacingEventId,
      replyId: reply?.eventId,
      replyTs: reply?.ts,
      replyEdit: reply?.edit,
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
      const summary = complete ? undefined : summaryReply;
      const proof = plaintextReplySource(
        room,
        visible,
        selectedReply,
        summary,
        bundle,
        replyParticipation
      );
      if (proof?.senderId === room.myUserId) next.ownReplyId = proof.eventId;
      next.presentation = {
        mentionsViewer: rootMentions,
        originalSenderIsViewer: rootEvent
          ? rootEvent.getOriginalContent()?.[ORIGINAL_SENDER_KEY] === userId
          : (saved?.originalSenderIsViewer ?? false),
        replyParticipation: proof,
        latestSender: p.lastSenderId,
        people: p.peopleIds ?? [],
        participants: p.participantIds,
        title,
        root: (p.captionSource ?? p.rootSource)?.text,
        caption: p.captionSource && {
          eventId: p.captionSource.eventId,
          edit: p.captionSource.edit,
        },
        preview: reply?.text,
        senderName:
          entry === live && p.lastSenderId
            ? (getMemberDisplayName(room, p.lastSenderId) ?? p.lastSenderDisplayName)
            : p.lastSenderDisplayName,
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
      waitsUntil: signals?.waitsUntil,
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
