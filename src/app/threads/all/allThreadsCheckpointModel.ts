import { Direction, RelationType, type MatrixEvent, type Room, type Thread } from 'matrix-js-sdk';
import { compareReplacementRevision, isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isUnreadableYet } from '../../matrix/decryptionWaits';
import { getSummaryLatestEvent } from '../../event-store/cache/cachedThreadSummary';
import { arePlainValuesEqual } from '../../lib/arePlainValuesEqual';
import type { LocalThreadSignalEvents } from '../cross-room/threadSignals';
import { getThreadSignalsReader } from '../cross-room/threadSignalsReader';
import { isRecord } from '../../lib/isRecord';
import { getMainTimelineReadTs, isMainTimelineMessageUnread } from '../../matrix/mainTimelineRead';
import { contextReceiptReadTs, type RoomReceiptLookup } from '../../matrix/receiptReadTs';
import { getMemberDisplayName } from '../../matrix/room';
import { ORIGINAL_SENDER_KEY } from '../../matrix/protocol/originalSender';
import { isTrustedMindroomAgent } from '../../matrix/protocol/agentTrustStore';
import { isSeenThreadRoot } from '../../matrix/seenThreadRoots';
import {
  getThreadSummaryEventInfo,
  isThreadSummaryEvent,
  pickLatestThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { getEligibleThreadSummaryReply } from '../../matrix/client/unopenedThreadEdits';
import {
  mergeThreadSources,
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
  countRepliesAfterSummary,
  latestThreadReplyPoint,
  reconcileThreadReplyCount,
  threadReplyPoint,
  type ThreadReplyObservation,
} from '../../matrix/client/threadReplyCounts';
import type { ThreadRecord } from '../../event-store/threads/types';
import {
  resolveThreadRootRevision,
  threadRecordInputs,
  type ThreadHistory,
} from '../../event-store/threads/threadRecord';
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
  isReplyUnread,
} from '../../event-store/threads/roomThreadList';
import {
  buildCrossRoomThreadIndexEntry,
  createCrossRoomThreadEntrySnapshot,
  type CrossRoomThreadIndexEntry,
} from '../cross-room/crossRoomThreadIndex';
import { getFinishingEdit, getThreadReplyActivityTs } from '../../event-store/threads/streamFinish';

const replyEvidence = (
  thread: Thread | null | undefined,
  loaded: MatrixEvent[],
  record?: ThreadRecord,
  fact?: AllThreadsFact,
  previous?: ThreadReplyObservation,
  omissionProvesZero = false
) => {
  const complete =
    omissionProvesZero ||
    (thread?.getUnfilteredTimelineSet().getLiveTimeline().getPaginationToken(Direction.Backward) ===
      null &&
      hasLoadedEveryThreadReply(thread));
  // A listing can move the latest reply back before we even capture the old SDK
  // summary. Remember that identity, not a timestamp that would block new history.
  const wire = thread?.serverThreadSummary;
  let displacedReplyId = fact?.displacedReplyId;
  if (wire && wire !== previous?.summary) {
    const latest = wire.latest_event;
    // A listing racing a live suffix is not itself evidence of a decrease.
    const suffix = latest ? countRepliesAfterSummary(loaded, wire) : 0;
    const prior = fact?.replyId ?? thread?.replyToEvent?.getId();
    const ts = fact?.replyTs ?? thread?.replyToEvent?.getTs();
    if (latest?.event_id === displacedReplyId) displacedReplyId = undefined;
    if (
      prior &&
      prior !== latest?.event_id &&
      wire.count + suffix < (fact?.replyCount ?? thread?.length ?? 0) &&
      (wire.count === 0 || (latest?.event_id && (ts ?? 0) > latest.origin_server_ts))
    )
      displacedReplyId = prior;
  }
  const eligible = displacedReplyId
    ? (event: MatrixEvent) =>
        event.getId() !== displacedReplyId && event.getRelation()?.event_id !== displacedReplyId
    : undefined;
  const visible = eligible ? loaded.filter(eligible) : loaded;
  const point = fact?.confirmedCount;
  const retained =
    point && fact?.replyCount !== undefined
      ? { count: fact.replyCount, through: point === true ? undefined : point }
      : undefined;
  const summary = complete
    ? undefined
    : reconcileThreadReplyCount(thread, retained, previous, eligible);
  const confirmed = complete ? visible.filter((event) => event.status === null) : undefined;
  const exactCount = confirmed?.length ?? summary?.count;
  const through = confirmed ? latestThreadReplyPoint(confirmed) : summary?.through;
  const serverReply = summary?.serverReply;
  const sdkReply = exactCount === 0 ? undefined : getEligibleThreadSummaryReply(thread, eligible);
  const fallbackReply = serverReply ?? threadReplyPoint(sdkReply);
  // The displayed preview can be an earlier reply when the newest event is a title or is opaque.
  const replyId =
    serverReply?.eventId || record?.presentation.replySource?.eventId || fallbackReply?.eventId;
  const decreased =
    exactCount !== undefined && exactCount < (fact?.replyCount ?? (fact?.replyId ? 1 : 0));
  const partial = !complete && exactCount !== 0;
  const participated =
    summary?.serverParticipated ??
    (!decreased && typeof point === 'object' && point.viewerParticipated);
  return {
    exactCount,
    displacedReplyId,
    eligible,
    visible,
    sdkReply,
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
};

const threadBundleForCheckpoint = (
  root: MatrixEvent | undefined,
  thread: Thread | null | undefined,
  { exactCount, through, eligible, sdkReply, displacedReplyId }: ReplyEvidence
): ThreadBundleEvidence | undefined => {
  if (exactCount === undefined) return undefined;
  const wire = thread?.serverThreadSummary;
  const latest = root && getSummaryLatestEvent(root.event);
  // Wire is a fresh observation, not an unsigned blob merged from saved-sync and cache copies.
  // On cold reopen the confirmed checkpoint supplies the same veto without an SDK thread.
  const cached =
    displacedReplyId && latest?.event_id === displacedReplyId
      ? undefined
      : getRootThreadBundle(root);
  // Only confirmed evidence can authorize participation, not a partially merged root bundle.
  const bundle = wire ?? cached;
  return {
    bundle: {
      ...(exactCount !== 0 && isRecord(bundle) && bundle),
      current_user_participated: through?.viewerParticipated,
    },
    eligible,
    sdkReply,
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
  selected: ThreadRevision | undefined,
  summary: MatrixEvent | undefined,
  bundle: MatrixEvent | undefined
) => {
  const direct = findInvolvedReply(visible, room.myUserId, selected);
  if (direct) return direct;
  const relay = [...visible, selected?.event, summary, bundle].findLast(
    (event) =>
      event &&
      isVisibleThreadReplyEvent(event, room) &&
      !isThreadSummaryEvent(event) &&
      event.getOriginalContent()?.[ORIGINAL_SENDER_KEY] === room.myUserId
  );
  if (relay)
    return { eventId: relay.getId()!, senderId: relay.getSender(), agentId: relay.getSender() };
  return undefined;
};

/** Add missing evidence to the ordinary cross-room record, before filtering or grouping. */
export const createCheckpointRoomReader = (
  room: Room,
  userId: string,
  statusMap = getRoomThreadSchedules(room).statusMap,
  removed?: (id: string) => boolean
) => {
  const snapshot = createCrossRoomThreadEntrySnapshot(room, statusMap);
  const fullyListed = hasCompleteServerThreadList(room);
  const receipts: RoomReceiptLookup = { room, targets: new Map() };
  const mainReadTs = getMainTimelineReadTs(room, userId, receipts);
  const gone = (id: string) => removed?.(id) || isKnownRedactedEventId(room, id);
  const now = Date.now();
  return (
    retainedFact: AllThreadsFact | undefined,
    live?: CrossRoomThreadIndexEntry,
    detachedEvents?: AllThreadsLocalEvents,
    previous?: ThreadReplyObservation,
    compact?: {
      record?: ThreadRecord;
      history?: ThreadHistory;
      summary?: ThreadRecord['presentation']['summaryInfo'];
    },
    listedId?: string
  ): CheckpointProjection => {
    if (listedId)
      live = buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: listedId,
        currentUserId: userId,
        ...snapshot(listedId),
      });
    const record = compact?.record ?? live?.threadRecord;
    const id = retainedFact?.id ?? live?.threadRootId ?? record?.threadRootId;
    const inputs = compact?.record && threadRecordInputs(compact.record);
    let history = inputs?.ignoreReplyFallback ? undefined : compact?.history;
    const observed = !!record || !!history?.root || !!history?.reply;
    const fact = retainedFact && scrubAllThreadsFact(retainedFact, gone);
    if (!id || (retainedFact ? !fact : gone(id)) || detachedEvents?.root?.isRedacted())
      return { removed: true };
    const restored = scrubAllThreadsLocalEvents(detachedEvents, gone);
    const thread = room.getThread(id);
    const loaded = getPreferredVisibleThreadReplyEvents(thread);
    const indexed = record
      ? hasCheckpointThreadEvidence(room, id, fact) || !!history?.reply
      : !!fact?.indexed;
    const omissionProvesZero = !!fact?.indexed && !indexed;
    // A live count already accounts for its redaction. The scrubbed count is only the fallback
    // when there is no previous live observation to reconcile against.
    const evidence = replyEvidence(
      thread,
      loaded,
      record,
      previous ? retainedFact : fact,
      previous,
      omissionProvesZero
    );
    const { complete, exactCount, decreased, superseded, visible, displacedReplyId } = evidence;
    if (history?.reply && (exactCount === 0 || history.reply.eventId === displacedReplyId))
      history = { ...history, reply: undefined, activity: undefined };
    const listed = getThreadListRoot(room, id);
    const sdkRoot = getThreadRootCandidate(room, id, thread);
    const liveRoot = sdkRoot ?? listed ?? inputs?.threadRootEvent;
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
    const selectedRoot = resolveThreadRootRevision(
      room,
      id,
      inputs?.threadRootEvent ?? localRoot,
      history?.root ? mergeThreadSources(room, savedRoot, history.root, history) : savedRoot,
      history
    );
    // An older live copy can still establish identity, not content or mentions.
    const root = selectedRoot?.event ?? liveRoot ?? localRoot;
    if (root?.isRedacted() || isNestedThreadReplyEvent(root)) return { removed: true };
    if (
      !record &&
      (indexed
        ? fullyListed && !listed && !complete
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
    const summaryReply = evidence.sdkReply;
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
    const kept = saved && (savedReply?.text || savedReply?.edit) ? savedReply : undefined;
    const retainedReply = mergeThreadSources(room, kept, history?.reply, history);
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
          thread?.timelineSet,
          history
        )
      : undefined;
    const detached = cachedReply?.getId() === replyId ? selectedReply?.event : undefined;
    // A pending question may also be the detached preview. Do not reintroduce a displaced
    // reply through its waiting pointer, or inject missing replies into a fully loaded history.
    const waiting = restored?.waiting?.filter(
      (event) =>
        permitted(event) &&
        exactCount !== 0 &&
        (!evidence.eligible || evidence.eligible(event)) &&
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

    // Rank eligible originals first. Even a read SDK tail can hide an unread wire reply.
    const wireReply = thread?.serverThreadSummary && bundle;
    const candidates = displacedReplyId ? [...visible, summaryReply, wireReply] : undefined;
    const latest =
      (record?.status.isUnread || detached || candidates) && thread && exactCount !== 0
        ? getUnreadThreadReply(thread, userId, receipts, detached ?? wireReply, candidates)
        : undefined;
    const eventId = latest?.getId();
    let unreadReply =
      latest && eventId && !gone(eventId)
        ? {
            eventId,
            ts: getThreadReplyActivityTs(latest, getFinishingEdit(latest, thread ?? undefined)),
          }
        : undefined;
    const previousUnread = fact?.unreadReply;
    if (
      previousUnread &&
      previousUnread.eventId !== current?.summaryInfo?.eventId &&
      !complete &&
      exactCount !== 0 &&
      (!decreased || previousUnread.eventId === evidence.replyId) &&
      previousUnread.ts > (unreadReply?.ts ?? -Infinity)
    ) {
      const readTs = contextReceiptReadTs(room, userId, thread ?? room, receipts, id, detached);
      unreadReply = previousUnread.ts > (readTs ?? -Infinity) ? previousUnread : undefined;
    }
    // Before SDK replay, a new finish advances saved activity; a correction only moves the edit.
    const savedReplyTs = fact?.replyId === replyId ? fact?.replyTs : undefined;
    const finish =
      detached && detached !== latest && getFinishingEdit(detached, thread ?? undefined);
    if (
      detached &&
      finish &&
      finish.getTs() > Math.max(savedReplyTs ?? -Infinity, unreadReply?.ts ?? -Infinity) &&
      !isThreadSummaryEvent(detached) &&
      (thread
        ? isReplyUnread(thread, userId, detached, undefined, receipts, detached)
        : detached.getSender() !== userId &&
          finish.getTs() >
            (contextReceiptReadTs(room, userId, room, receipts, id, detached) ?? -Infinity))
    )
      unreadReply = { eventId: detached.getId()!, ts: finish.getTs() };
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
      compact?.summary,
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
    if (compact || fact || exactCount !== undefined) {
      const projected = buildCrossRoomThreadIndexEntry({
        room,
        threadRootId: id,
        threadRootEvent:
          !selectedRoot && root?.isDecryptionFailure() ? root : (selectedRoot?.event ?? null),
        currentUserId: userId,
        summaryInfo,
        bundledPreviews,
        compact: compact && { inputs, record, history },
        ...snapshot(id),
        evidence: {
          visibleReplies: visible,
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
    // Without live evidence the snapshot advances only the edited preview, not the row.
    if (
      !observed ||
      !entry ||
      !id.startsWith('$') ||
      record?.status.hasPendingSend ||
      record?.status.hasFailedSend
    )
      return { entry, local };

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
      displacedReplyId,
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
      const proof =
        plaintextReplySource(room, visible, selectedReply, summary, bundle) ?? replyParticipation;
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
