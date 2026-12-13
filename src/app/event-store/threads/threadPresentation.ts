import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { TFunction } from 'i18next';
import {
  getThreadPreviewLocalization,
  localizeThreadPreview,
  resolveThreadPreview,
  type ThreadPreviewLocalization,
} from './threadMessagePreview';
import {
  getThreadSummaryInfosFromEventSources,
  getThreadSummaryEventInfo,
  isThreadSummaryContent,
  pickLatestThreadSummaryInfo,
  type ThreadSummaryInfo,
} from '../../matrix/protocol/threadSummary';
import { hasLikelyIncompleteStreamingBody } from './threadEditBackfill';
import {
  resolveThreadRevision,
  threadPreviewSource,
  type ThreadRevision,
  type ThreadSource,
} from './threadRevision';
import { isFoldedSecretRequestEvent } from '../../matrix/protocol/secretRequestPreview';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { getMemberDisplayName } from '../../matrix/room';
import {
  getRetainedThreadSummaryReply,
  getThreadSummaryReply,
} from '../../matrix/client/unopenedThreadEdits';
import { getBundledThreadPreviews, getThreadPreviewRevisionTs } from './threadBundledPreviews';
import { getFinishingEdit, getThreadReplyActivityTs } from './streamFinish';
import { pickPreferredThreadRootPreviewText } from './compactThreadRootData';
import {
  getEventPreviewContent,
  getPreferredVisibleThreadReplyEvents,
  getThreadParticipantSenderId,
  getVisibleThreadMessageCount,
  hasLoadedEveryThreadReply,
  isVisibleThreadReplyEvent,
  type VisibleThreadEventCollectionLike,
} from './threadUtils';

/** Overview cache text can lack a source, for example a decryption placeholder. */
export type CachedThreadReply = Partial<
  Pick<ThreadSource, 'eventId' | 'ts' | 'edit' | 'text' | 'senderId'>
>;

const replyRevisionTs = (source?: CachedThreadReply) =>
  source?.edit ? Math.max(source.ts ?? 0, source.edit.ts) : source?.ts;

/** Only activity can put one identified reply ahead of another. */
export const replyOrderTimestamps = (candidate?: CachedThreadReply, current?: CachedThreadReply) =>
  candidate?.eventId &&
  current?.eventId &&
  candidate.eventId !== current.eventId &&
  candidate.ts !== undefined &&
  current.ts !== undefined
    ? ([candidate.ts, current.ts] as const)
    : ([replyRevisionTs(candidate), replyRevisionTs(current)] as const);

export type ThreadPresentationSnapshot = {
  summaryInfo: ThreadSummaryInfo | undefined;
  summaryText: string | undefined;
  rootPreviewText: string | undefined;
  latestReplyPreviewText: string | undefined;
  latestReplyTs?: number;
  rootPreviewLocalization?: ThreadPreviewLocalization;
  latestReplyPreviewLocalization?: ThreadPreviewLocalization;
  lastSenderId: string | undefined;
  lastSenderDisplayName: string | undefined;
  messageCount: number;
  /** Matrix revisions that actually supplied the displayed text (not the newest thread event). */
  rootSource?: ThreadSource;
  captionSource?: ThreadSource;
  replySource?: ThreadSource;
};

type ResolveThreadSummaryInfoOptions = {
  preferredSummaryInfo?: ThreadSummaryInfo;
  thread?: VisibleThreadEventCollectionLike | null;
};

export const resolveThreadSummaryInfo = ({
  preferredSummaryInfo,
  thread,
}: ResolveThreadSummaryInfoOptions): ThreadSummaryInfo | undefined =>
  pickLatestThreadSummaryInfo(
    ...getThreadSummaryInfosFromEventSources(
      thread?.replyToEvent && isVisibleThreadReplyEvent(thread.replyToEvent, thread.room)
        ? [thread.replyToEvent]
        : undefined
    ),
    preferredSummaryInfo,
    ...getThreadSummaryInfosFromEventSources(thread?.events, thread?.timeline)
  );

type ResolveThreadRootPreviewTextOptions = {
  preferredPreviewText?: string;
  room: Room;
  rootEvent?: MatrixEvent;
  rootRevision?: ThreadRevision;
  threadRootId: string;
};

// A failed decryption can supply a label, never a revision to retain.
const decryptionPlaceholder = (event?: MatrixEvent) =>
  event?.isDecryptionFailure?.() ? resolveThreadPreview(event.getContent()) : undefined;

const resolveRootPreview = ({
  room,
  threadRootId,
  rootEvent,
  preferredPreviewText,
  rootRevision,
}: ResolveThreadRootPreviewTextOptions) => {
  if (preferredPreviewText && !hasLikelyIncompleteStreamingBody(preferredPreviewText)) {
    return { rootPreviewText: preferredPreviewText };
  }
  const revision =
    rootRevision ??
    (rootEvent &&
      resolveThreadRevision(
        room,
        threadRootId,
        [rootEvent],
        undefined,
        room.getUnfilteredTimelineSet?.()
      ));
  const source = revision && threadPreviewSource(revision);
  const rootPreviewText = pickPreferredThreadRootPreviewText({
    preferredPreviewText,
    fallbackPreviewText: source?.text,
  });
  return {
    rootPreviewText: rootPreviewText ?? decryptionPlaceholder(rootEvent)?.text,
    rootSource: rootPreviewText === source?.text ? source : undefined,
  };
};

export const resolveThreadRootPreviewText = (options: ResolveThreadRootPreviewTextOptions) =>
  resolveRootPreview(options).rootPreviewText;

/** The title and root fallback shared by cards and title-only consumers. */
export const resolveThreadPrimaryPresentation = (
  options: ResolveThreadRootPreviewTextOptions &
    ResolveThreadSummaryInfoOptions & { bundledPreviews?: { title?: MatrixEvent } }
) => {
  const { room, rootEvent, thread, preferredSummaryInfo, bundledPreviews } = options;
  const { title } =
    bundledPreviews ?? getBundledThreadPreviews(room, rootEvent ?? thread?.rootEvent);
  const summaryInfo = resolveThreadSummaryInfo({
    preferredSummaryInfo: pickLatestThreadSummaryInfo(
      title ? getThreadSummaryEventInfo(title) : undefined,
      preferredSummaryInfo
    ),
    thread,
  });
  const rootPreview = resolveRootPreview(options);
  const rootPreviewLocalization = rootPreview.rootSource
    ? rootPreview.rootSource.localization
    : getThreadPreviewLocalization(getEventPreviewContent(rootEvent), rootPreview.rootPreviewText);
  return {
    summaryInfo,
    summaryText: summaryInfo?.summaryText,
    ...rootPreview,
    ...(rootPreviewLocalization ? { rootPreviewLocalization } : {}),
  };
};

/** Last usable evidence for a card, not an alternate rendered record. */
export type ThreadPreviewEvidence = {
  root?: ThreadRevision;
  caption?: ThreadSource;
  reply?: ThreadRevision;
  detachedCaption?: MatrixEvent;
  sender?: { id: string; name?: string };
};

type ResolveThreadPresentationSnapshotOptions = {
  bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
  fallbackReply?: CachedThreadReply;
  fallbackLatestReplyTs?: number;
  /** Stands in for the cached reply's time when only the thread's activity is known. */
  fallbackLastActivityTs?: number;
  fallbackLastSenderId?: string;
  fallbackLatestReplyPreviewText?: string;
  fallbackMessageCount?: number;
  exactMessageCount?: number;
  minimumMessageCount?: number;
  fallbackParticipantIds?: string[];
  preferredRootPreviewText?: string;
  preferredSummaryInfo?: ThreadSummaryInfo;
  room: Room;
  rootEvent?: MatrixEvent;
  rootCaptionId?: string;
  rootMemberIds?: ReadonlySet<string>;
  originalTextByFile?: ReadonlyMap<string, MatrixEvent>;
  thread?: VisibleThreadEventCollectionLike | null;
  threadRootId: string;
  visibleReplyEvents?: MatrixEvent[];
  /** Per-pass member display-name memo shared across records in one room build. */
  memberDisplayNameCache?: Map<string, string | undefined>;
  evidence?: ThreadPreviewEvidence;
};

export const resolveThreadPresentationSnapshot = ({
  room,
  threadRootId,
  thread,
  rootEvent,
  rootCaptionId,
  rootMemberIds,
  originalTextByFile,
  preferredSummaryInfo,
  preferredRootPreviewText,
  fallbackReply,
  fallbackLatestReplyPreviewText,
  fallbackLastSenderId,
  fallbackMessageCount,
  exactMessageCount,
  minimumMessageCount = 0,
  fallbackParticipantIds,
  visibleReplyEvents,
  fallbackLatestReplyTs,
  fallbackLastActivityTs,
  bundledPreviews,
  memberDisplayNameCache,
  evidence,
}: ResolveThreadPresentationSnapshotOptions): ThreadPresentationSnapshot => {
  fallbackLatestReplyPreviewText = fallbackReply?.text ?? fallbackLatestReplyPreviewText;
  fallbackLastSenderId = fallbackReply?.senderId ?? fallbackLastSenderId;
  fallbackLatestReplyTs = replyRevisionTs(fallbackReply) ?? fallbackLatestReplyTs;
  const viewerUserId = room.myUserId || undefined;
  const isFolded = (event: MatrixEvent) => isFoldedSecretRequestEvent(event, viewerUserId, room);
  const isSendPart = (id = '') => rootMemberIds?.has(id) || originalTextByFile?.has(id);
  const bundle = bundledPreviews ?? getBundledThreadPreviews(room, rootEvent ?? thread?.rootEvent);
  const cachedReplyTs = fallbackLatestReplyTs ?? fallbackLastActivityTs;
  const replyEvents = visibleReplyEvents ?? getPreferredVisibleThreadReplyEvents(thread);
  const summaryReply = bundle.source ? bundle.source.sdkReply : getThreadSummaryReply(thread);
  const finishOf = (event: MatrixEvent) => getFinishingEdit(event, thread ?? undefined);
  const knownReplies = [
    ...replyEvents,
    ...(bundle.source
      ? [summaryReply]
      : [thread?.replyToEvent, getRetainedThreadSummaryReply(thread)]),
  ];
  // A root fetched earlier keeps the server's previews of that moment. Once this device knows a
  // newer thread event, or a newer revision of the bundle's latest one, its reply is out of date.
  const bundleLatest = bundle.latest;
  const outgrown =
    !!bundleLatest &&
    knownReplies.some(
      (event) =>
        !!event &&
        (event.getId() === bundleLatest.id
          ? getThreadPreviewRevisionTs(event) > bundleLatest.ts
          : getThreadReplyActivityTs(event, finishOf(event)) > bundleLatest.ts)
    );
  const bundledReply = outgrown ? undefined : bundle.reply;
  const visibleCount =
    exactMessageCount ?? getVisibleThreadMessageCount(thread, fallbackMessageCount, replyEvents);
  // A cached preview can predate grouping. If the root's parts account for the whole count,
  // there is no independent reply to show from that cache. Known replies still win below.
  const onlyRootParts = rootMemberIds?.size === visibleCount;
  // A cached prompt from a secret request that has since folded must not outlive its folding edit
  // and shadow an older agent reply; cached answers predating the request (< event.getTs()), from
  // another sender, or genuinely newer after the fold (> revisionTs) still win.
  const cachedSupersededByFoldedSecret =
    cachedReplyTs !== undefined &&
    knownReplies.some(
      (event) =>
        !!event &&
        isFolded(event) &&
        (!fallbackLastSenderId || fallbackLastSenderId === event.getSender()) &&
        cachedReplyTs >= event.getTs() &&
        getThreadPreviewRevisionTs(event) >= cachedReplyTs
    );
  // Only the extra slots need bookkeeping. Walk the loaded replies once, resolving all
  // copies of each ID together before deciding whether it is a caption, title or reply.
  const selected = evidence?.reply;
  const extras = [summaryReply, bundledReply, evidence?.detachedCaption];
  // An attachment owner can live in an older SDK segment or a retained Classic page.
  const owners = originalTextByFile?.size
    ? new Map([...originalTextByFile.values()].map((event) => [event.getId()!, event]))
    : undefined;
  const remaining = new Set([
    selected?.source.eventId,
    rootCaptionId,
    ...extras.map((e) => e?.getId()),
    ...(owners?.keys() ?? []),
  ]);
  let caption: ThreadSource | undefined;
  let reply: ThreadSource | undefined;
  let failedReply: MatrixEvent | undefined;
  let retainedOwner = false;
  const consider = (id: string, loaded?: MatrixEvent) => {
    const extra = remaining.delete(id);
    const isCaption = id === rootCaptionId;
    if (!isCaption && (id === threadRootId || isSendPart(id))) return;
    // An ordinary edit cannot move an older loaded event ahead of the displayed reply.
    const activity = loaded && getThreadReplyActivityTs(loaded, finishOf(loaded));
    if (!extra && reply && activity !== undefined && activity <= (reply.ts ?? 0)) return;
    const owner = owners?.get(id);
    const copies = extra ? [loaded, ...extras, owner] : [loaded];
    const revision =
      selected?.source.eventId === id
        ? selected
        : resolveThreadRevision(
            room,
            id,
            copies,
            isCaption ? evidence?.caption : undefined,
            thread?.timelineSet
          );
    if (isCaption) {
      if (revision) caption = threadPreviewSource(revision);
      return;
    }
    const event = revision
      ? revision.event
      : copies.find((copy) => copy?.getId() === id && copy.isDecryptionFailure?.());
    if (
      event &&
      (!isVisibleThreadReplyEvent(event, room) ||
        isFolded(event) ||
        isThreadSummaryContent(revision?.content ?? {}))
    )
      return;
    if (!revision) {
      if (
        event &&
        !isKnownRedactedEventId(room, id) &&
        event.getTs() > (failedReply?.getTs() ?? -Infinity)
      )
        failedReply = event;
      return;
    }
    const ts = event
      ? event === loaded
        ? activity
        : getThreadReplyActivityTs(event, finishOf(event))
      : revision.source.ts;
    if (reply && (ts ?? 0) <= (reply.ts ?? 0)) return;
    const preview = threadPreviewSource(revision);
    if (preview.text) {
      reply = { ...preview, ts };
      retainedOwner = !loaded && !!owner && event === owner;
    }
  };
  for (let i = replyEvents.length - 1; i >= 0; i -= 1) {
    const event = replyEvents[i]!;
    consider(event.getId()!, event);
  }
  for (const id of remaining) if (id) consider(id);

  // Project current summary files to their owner; without a bundle require cache identity.
  const cachedId = fallbackReply?.eventId;
  const cacheAnchorId = (event?: MatrixEvent) => {
    if (!event) return undefined;
    const id = event.getId()!;
    const owner = originalTextByFile?.get(id);
    if (!owner) return id;
    return !outgrown &&
      (event === bundledReply ||
        id === bundleLatest?.id ||
        (cachedId && event === thread?.replyToEvent)) &&
      cachedReplyTs !== undefined &&
      isVisibleThreadReplyEvent(event, room) &&
      !hasLoadedEveryThreadReply(thread)
      ? owner.getId()
      : undefined;
  };
  const cachedEditId = fallbackReply?.edit?.eventId;
  const allowFallback =
    !onlyRootParts &&
    !cachedSupersededByFoldedSecret &&
    (!cachedId ||
      !originalTextByFile?.size ||
      (!originalTextByFile.has(cachedId) &&
        !isKnownRedactedEventId(room, cachedId) &&
        (!cachedEditId || !isKnownRedactedEventId(room, cachedEditId))));
  if (allowFallback && fallbackLatestReplyPreviewText && reply) {
    const datedRetainedOwner = retainedOwner && fallbackLatestReplyTs !== undefined;
    // Compare identities for projected owners only; keep legacy fallback elsewhere.
    const [cacheTs, comparisonTs] = replyOrderTimestamps(
      owners?.has(reply.eventId) && fallbackReply?.ts !== undefined
        ? fallbackReply
        : { ts: cachedReplyTs },
      datedRetainedOwner && !cachedId ? { ts: reply.ts } : reply
    );
    if (
      (cacheTs === undefined ? !replyEvents.length : cacheTs > (comparisonTs ?? 0)) &&
      (datedRetainedOwner ||
        reply.eventId === cacheAnchorId(summaryReply) ||
        (cacheAnchorId(bundledReply) &&
          !knownReplies.some(
            (event) => event && event.getId() === bundledReply?.getId() && isFolded(event)
          )))
    )
      reply = undefined;
  }
  const fallback = !reply && allowFallback;
  const text = reply?.text ?? (fallback ? fallbackLatestReplyPreviewText : undefined);
  const placeholder = text ? undefined : failedReply;
  const lastEvent =
    !text &&
    !placeholder &&
    replyEvents.findLast(
      (event) =>
        !!getThreadParticipantSenderId(event) && !isFolded(event) && !isSendPart(event.getId())
    );
  const display = reply ?? decryptionPlaceholder(placeholder);
  const lastSenderId =
    reply?.senderId ??
    placeholder?.getSender() ??
    (lastEvent ? getThreadParticipantSenderId(lastEvent) : undefined) ??
    (fallback ? fallbackLastSenderId : undefined) ??
    (onlyRootParts ? undefined : fallbackParticipantIds?.find((candidateId) => !!candidateId));
  let resolvedMemberDisplayName: string | undefined;
  if (lastSenderId) {
    if (memberDisplayNameCache?.has(lastSenderId)) {
      resolvedMemberDisplayName = memberDisplayNameCache.get(lastSenderId);
    } else {
      resolvedMemberDisplayName = getMemberDisplayName(room, lastSenderId);
      memberDisplayNameCache?.set(lastSenderId, resolvedMemberDisplayName);
    }
  }
  const lastSenderDisplayName = lastSenderId
    ? (resolvedMemberDisplayName ??
      (evidence?.sender?.id === lastSenderId ? evidence.sender.name : undefined) ??
      lastSenderId)
    : undefined;
  const primary = resolveThreadPrimaryPresentation({
    room,
    threadRootId,
    rootEvent,
    rootRevision: evidence?.root,
    thread,
    preferredSummaryInfo,
    preferredPreviewText: preferredRootPreviewText,
    bundledPreviews: bundle,
  });
  return {
    ...primary,
    ...(caption && { captionSource: caption }),
    ...(caption?.text && {
      rootPreviewText: caption.text,
      rootPreviewLocalization: caption.localization,
    }),
    latestReplyPreviewText: text ?? display?.text,
    ...(reply && { replySource: reply }),
    latestReplyTs: reply ? replyRevisionTs(reply) : fallback ? fallbackLatestReplyTs : undefined,
    ...(display?.localization && { latestReplyPreviewLocalization: display.localization }),
    lastSenderId,
    lastSenderDisplayName,
    messageCount:
      exactMessageCount ??
      Math.max(
        typeof primary.summaryInfo?.messageCount === 'number'
          ? primary.summaryInfo.messageCount
          : 0,
        visibleCount,
        minimumMessageCount
      ),
  };
};

export const getThreadPrimarySummaryText = (
  {
    summaryText,
    rootPreviewText,
    rootPreviewLocalization,
  }: Pick<
    ThreadPresentationSnapshot,
    'summaryText' | 'rootPreviewText' | 'rootPreviewLocalization'
  >,
  t?: TFunction
): string | undefined =>
  summaryText !== undefined
    ? localizeThreadPreview(summaryText, undefined, t)
    : localizeThreadPreview(rootPreviewText, rootPreviewLocalization, t);
