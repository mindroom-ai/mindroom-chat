import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { TFunction } from 'i18next';
import {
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
import {
  isThreadEventRemoved,
  mergeThreadSources,
  resolveThreadRevision,
  threadPreviewSource,
  type ThreadRevision,
  type ThreadRevisionPage,
  type ThreadSource,
} from './threadRevision';
import { retainedThreadSummaries } from './threadSummarySelection';
import { isFoldedSecretRequestEvent } from '../../matrix/protocol/secretRequestPreview';
import { getMemberDisplayName } from '../../matrix/room';
import {
  getRetainedThreadSummaryReply,
  getThreadSummaryReply,
} from '../../matrix/client/unopenedThreadEdits';
import { getBundledThreadPreviews, getThreadPreviewRevisionTs } from './threadBundledPreviews';
import { getFinishingEdit, getThreadReplyActivityTs } from './streamFinish';
import {
  getPreferredVisibleThreadReplyEvents,
  getThreadParticipantSenderId,
  getVisibleThreadMessageCount,
  isVisibleThreadReplyEvent,
  type VisibleThreadEventCollectionLike,
} from './threadUtils';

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
  page?: ThreadRevisionPage;
  fallbackSummaryInfo?: ThreadSummaryInfo;
  preferredSummaryInfo?: ThreadSummaryInfo;
  thread?: VisibleThreadEventCollectionLike | null;
};

export const resolveThreadSummaryInfo = ({
  page,
  bundledTitle,
  fallbackSummaryInfo,
  preferredSummaryInfo,
  thread,
}: ResolveThreadSummaryInfoOptions & { bundledTitle?: MatrixEvent }):
  ThreadSummaryInfo | undefined =>
  pickLatestThreadSummaryInfo(
    ...retainedThreadSummaries(
      page?.removed,
      ...getThreadSummaryInfosFromEventSources(
        thread?.replyToEvent && isVisibleThreadReplyEvent(thread.replyToEvent, thread.room)
          ? [thread.replyToEvent]
          : undefined
      ),
      bundledTitle ? getThreadSummaryEventInfo(bundledTitle) : undefined,
      preferredSummaryInfo,
      fallbackSummaryInfo,
      ...getThreadSummaryInfosFromEventSources(thread?.events, thread?.timeline)
    )
  );

type ResolveThreadRootPreviewTextOptions = {
  room: Room;
  rootEvent?: MatrixEvent;
  rootRevision?: ThreadRevision;
  page?: ThreadRevisionPage;
  threadRootId: string;
};

// A failed decryption can supply a label, never a revision to retain.
const decryptionPlaceholder = (event?: MatrixEvent) =>
  event?.isDecryptionFailure?.() ? resolveThreadPreview(event.getContent()) : undefined;

const resolveRootPreview = ({
  room,
  threadRootId,
  rootEvent,
  rootRevision,
  page,
}: ResolveThreadRootPreviewTextOptions) => {
  if (page?.removed?.includes(threadRootId)) return { rootPreviewText: undefined };
  const revision =
    rootRevision ??
    (rootEvent &&
      resolveThreadRevision(
        room,
        threadRootId,
        [rootEvent],
        undefined,
        room.getUnfilteredTimelineSet?.(),
        page
      ));
  const source = revision && threadPreviewSource(revision);
  const preview = source ?? decryptionPlaceholder(rootEvent);
  return {
    rootPreviewText: preview?.text,
    rootSource: source,
    ...(preview?.localization && { rootPreviewLocalization: preview.localization }),
  };
};

export const resolveThreadRootPreviewText = (options: ResolveThreadRootPreviewTextOptions) =>
  resolveRootPreview(options).rootPreviewText;

/** The title and root fallback shared by cards and title-only consumers. */
export const resolveThreadPrimaryPresentation = (
  options: ResolveThreadRootPreviewTextOptions &
    ResolveThreadSummaryInfoOptions & { bundledPreviews?: { title?: MatrixEvent } }
) => {
  const { room, rootEvent, thread, bundledPreviews } = options;
  const { title } =
    bundledPreviews ?? getBundledThreadPreviews(room, rootEvent ?? thread?.rootEvent);
  const summaryInfo = resolveThreadSummaryInfo({ ...options, bundledTitle: title });
  return {
    summaryInfo,
    summaryText: summaryInfo?.summaryText,
    ...resolveRootPreview(options),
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

type ResolveThreadPresentationSnapshotOptions = ResolveThreadSummaryInfoOptions & {
  bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
  historyReply?: ThreadSource;
  fallbackMessageCount?: number;
  exactMessageCount?: number;
  minimumMessageCount?: number;
  fallbackParticipantIds?: string[];
  room: Room;
  rootEvent?: MatrixEvent;
  rootCaptionId?: string;
  rootMemberIds?: ReadonlySet<string>;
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
  preferredSummaryInfo,
  fallbackSummaryInfo,
  historyReply,
  page,
  fallbackMessageCount,
  exactMessageCount,
  minimumMessageCount = 0,
  fallbackParticipantIds,
  visibleReplyEvents,
  bundledPreviews,
  memberDisplayNameCache,
  evidence,
}: ResolveThreadPresentationSnapshotOptions): ThreadPresentationSnapshot => {
  const viewerUserId = room.myUserId || undefined;
  const isFolded = (event: MatrixEvent) => isFoldedSecretRequestEvent(event, viewerUserId, room);
  const isRootPart = (event: MatrixEvent) => !!rootMemberIds?.has(event.getId() ?? '');
  const bundle = bundledPreviews ?? getBundledThreadPreviews(room, rootEvent ?? thread?.rootEvent);
  const replyEvents = visibleReplyEvents ?? getPreferredVisibleThreadReplyEvents(thread);
  const summaryReply = bundle.source ? bundle.source.sdkReply : getThreadSummaryReply(thread);
  const finishOf = (event: MatrixEvent) => getFinishingEdit(event, thread ?? undefined);
  const known = bundle.source
    ? [summaryReply]
    : [thread?.replyToEvent, getRetainedThreadSummaryReply(thread)];
  // A root fetched earlier keeps the server's previews of that moment. Once this device knows a
  // newer thread event, or a newer revision of the bundle's latest one, its reply is out of date.
  const bundleLatest = bundle.latest;
  const outgrown =
    !!bundleLatest &&
    [...replyEvents, ...known].some(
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
  // Only the extra slots need bookkeeping. Walk the loaded replies once, resolving all
  // copies of each ID together before deciding whether it is a caption, title or reply.
  const selected = evidence?.reply;
  // A title can displace a folded request from the SDK summary. Consult its retained
  // copy for a matching observation, without presenting it as another reply.
  const extras = [summaryReply, bundledReply, evidence?.detachedCaption, selected?.event];
  const remaining = new Set([
    selected?.source.eventId,
    historyReply?.eventId,
    rootCaptionId,
    ...extras.map((e) => e?.getId()),
  ]);
  let caption: ThreadSource | undefined;
  let reply: ThreadSource | undefined;
  let failedReply: MatrixEvent | undefined;
  const consider = (id: string, loaded?: MatrixEvent) => {
    const extra = remaining.delete(id);
    const isCaption = id === rootCaptionId;
    if (!isCaption && rootMemberIds?.has(id)) return;
    // An ordinary edit cannot move an older loaded event ahead of the displayed reply.
    const activity = loaded && getThreadReplyActivityTs(loaded, finishOf(loaded));
    if (!extra && reply && activity !== undefined && activity <= (reply.ts ?? 0)) return;
    const copies = extra ? [loaded, ...extras, ...known] : [loaded];
    const saved = isCaption
      ? evidence?.caption
      : selected?.source.eventId === id && !selected.event
        ? selected.source
        : undefined;
    const history =
      historyReply?.eventId === id && (isCaption || !onlyRootParts) ? historyReply : undefined;
    const revision = resolveThreadRevision(
      room,
      id,
      copies,
      history && saved ? mergeThreadSources(room, saved, history, page) : (saved ?? history),
      thread?.timelineSet,
      page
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
        !isThreadEventRemoved(room, id, page) &&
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
    // A readable edit can intentionally clear the preview. Retain its revision even
    // then, so a later pass cannot revive an older copy of the same reply.
    if (preview.text || preview.edit) reply = { ...preview, ts };
  };
  for (let i = replyEvents.length - 1; i >= 0; i -= 1) {
    const event = replyEvents[i]!;
    consider(event.getId()!, event);
  }
  for (const id of remaining) if (id) consider(id);

  const placeholder = reply ? undefined : failedReply;
  const lastEvent =
    !reply &&
    !placeholder &&
    replyEvents.findLast(
      (event) => !!getThreadParticipantSenderId(event) && !isFolded(event) && !isRootPart(event)
    );
  const display = reply ?? decryptionPlaceholder(placeholder);
  const lastSenderId =
    reply?.senderId ??
    placeholder?.getSender() ??
    (lastEvent ? getThreadParticipantSenderId(lastEvent) : undefined) ??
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
    page,
    thread,
    preferredSummaryInfo,
    fallbackSummaryInfo,
    bundledPreviews: bundle,
  });
  return {
    ...primary,
    ...(caption && { captionSource: caption }),
    ...(caption?.text && {
      rootPreviewText: caption.text,
      rootPreviewLocalization: caption.localization,
    }),
    latestReplyPreviewText: display?.text,
    ...(reply && { replySource: reply }),
    latestReplyTs: reply?.edit ? Math.max(reply.ts ?? 0, reply.edit.ts) : reply?.ts,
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
