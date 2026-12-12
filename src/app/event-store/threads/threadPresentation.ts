import { getBundledSubmissionReply, projectThreadSubmission } from './submissionCounts';
import { getRootSubmissionGroup } from './submissionGroups';
import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { TFunction } from 'i18next';
import {
  getThreadPreviewLocalization,
  localizeThreadPreview,
  resolveThreadPreview,
  type ThreadPreview,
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
import { isFoldedSecretRequestEvent } from '../../matrix/protocol/secretRequestPreview';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../../matrix/room';
import {
  getRetainedThreadSummaryReply,
  getThreadSummaryReply,
} from '../../matrix/client/unopenedThreadEdits';
import { getBundledThreadPreviews, getThreadPreviewRevisionTs } from './threadBundledPreviews';
import { getFinishingEdit, getThreadReplyActivityTs } from './streamFinish';
import {
  getCompactThreadRootBodyPreviewText,
  pickPreferredThreadRootPreviewText,
} from './compactThreadRootData';
import {
  getEventPreviewContent,
  getPreferredVisibleThreadReplyEvents,
  getThreadParticipantSenderId,
  getVisibleThreadEventBodyPreviewText,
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
  displayedReplyCount?: number;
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
  threadRootId: string;
};

export const resolveThreadRootPreviewText = ({
  room,
  threadRootId,
  rootEvent,
  preferredPreviewText,
}: ResolveThreadRootPreviewTextOptions): string | undefined => {
  if (preferredPreviewText && !hasLikelyIncompleteStreamingBody(preferredPreviewText)) {
    return preferredPreviewText;
  }
  return pickPreferredThreadRootPreviewText({
    preferredPreviewText,
    fallbackPreviewText:
      getCompactThreadRootBodyPreviewText(rootEvent, {
        eventId: threadRootId,
        room,
      }) ?? getVisibleThreadEventBodyPreviewText(rootEvent),
  });
};

/** The title and root fallback shared by cards and title-only consumers. */
export const resolveThreadPrimaryPresentation = (
  options: ResolveThreadRootPreviewTextOptions &
    ResolveThreadSummaryInfoOptions & {
      bundledPreviews?: { title?: MatrixEvent };
      rootSubmissionCaption?: MatrixEvent | null;
    }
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
  const root = rootEvent ?? thread?.rootEvent;
  const bundledSubmission = getBundledSubmissionReply(room, root);
  const rootSubmissionCaption =
    options.rootSubmissionCaption !== undefined
      ? options.rootSubmissionCaption
      : getRootSubmissionGroup(root, [
          ...getPreferredVisibleThreadReplyEvents(thread),
          ...(thread?.replyToEvent ? [thread.replyToEvent] : []),
          ...(bundledSubmission ? [bundledSubmission] : []),
        ])?.caption;
  const rootPreviewText =
    getVisibleThreadEventBodyPreviewText(rootSubmissionCaption ?? undefined) ??
    resolveThreadRootPreviewText(options);
  const rootPreviewLocalization = getThreadPreviewLocalization(
    getEventPreviewContent(rootSubmissionCaption ?? rootEvent),
    rootPreviewText
  );
  return {
    summaryInfo,
    summaryText: summaryInfo?.summaryText,
    rootPreviewText,
    ...(rootPreviewLocalization ? { rootPreviewLocalization } : {}),
  };
};

const resolveRenderableReplyPreview = (
  event: MatrixEvent | undefined,
  viewerUserId: string | undefined,
  edit?: MatrixEvent
): ThreadPreview | undefined => {
  if (
    !event ||
    isThreadSummaryContent(event.getContent?.() ?? {}) ||
    isFoldedSecretRequestEvent(event, viewerUserId)
  ) {
    return undefined;
  }
  const preview = resolveThreadPreview(
    edit ? getLatestMessageContent(event, edit) : getEventPreviewContent(event)
  );
  return preview.text ? preview : undefined;
};

type ResolveThreadPresentationSnapshotOptions = {
  bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
  fallbackLatestReplyTs?: number;
  /** Stands in for the cached reply's time when only the thread's activity is known. */
  fallbackLastActivityTs?: number;
  fallbackLastSenderId?: string;
  fallbackLatestReplyPreviewText?: string;
  fallbackMessageCount?: number;
  fallbackParticipantIds?: string[];
  preferredRootPreviewText?: string;
  preferredSummaryInfo?: ThreadSummaryInfo;
  room: Room;
  rootEvent?: MatrixEvent;
  thread?: VisibleThreadEventCollectionLike | null;
  threadRootId: string;
  visibleReplyEvents?: MatrixEvent[];
  cachedSubmissionEvents?: readonly MatrixEvent[];
  submission?: ReturnType<typeof projectThreadSubmission>;
  /** Per-pass member display-name memo shared across records in one room build. */
  memberDisplayNameCache?: Map<string, string | undefined>;
};

export const resolveThreadPresentationSnapshot = ({
  room,
  threadRootId,
  thread,
  rootEvent,
  preferredSummaryInfo,
  preferredRootPreviewText,
  fallbackLatestReplyPreviewText,
  fallbackLastSenderId,
  fallbackMessageCount,
  fallbackParticipantIds,
  visibleReplyEvents,
  cachedSubmissionEvents = [],
  submission,
  fallbackLatestReplyTs,
  fallbackLastActivityTs,
  bundledPreviews,
  memberDisplayNameCache,
}: ResolveThreadPresentationSnapshotOptions): ThreadPresentationSnapshot => {
  const viewerUserId = room.myUserId || undefined;
  const isFolded = (event: MatrixEvent) => isFoldedSecretRequestEvent(event, viewerUserId, room);
  const bundle = bundledPreviews ?? getBundledThreadPreviews(room, rootEvent ?? thread?.rootEvent);
  const cachedReplyTs = fallbackLatestReplyTs ?? fallbackLastActivityTs;
  const rawReplies = visibleReplyEvents ?? getPreferredVisibleThreadReplyEvents(thread);
  const root = rootEvent ?? thread?.rootEvent;
  const bundledSubmission = getBundledSubmissionReply(room, root);
  const { rootChildIds, rootCaption, displayedReplyCount } =
    submission ??
    projectThreadSubmission(root, thread, fallbackMessageCount, {
      room,
      replyEvents: rawReplies,
      cachedReplies: cachedSubmissionEvents,
      bundledPreviews: bundle,
    });
  const replyEvents = rawReplies.filter((event) => !rootChildIds.has(event.getId()));
  const summaryCandidate = getThreadSummaryReply(thread);
  const summaryReply = rootChildIds.has(summaryCandidate?.getId()) ? undefined : summaryCandidate;
  const finishOf = (event: MatrixEvent) => getFinishingEdit(event, thread ?? undefined);
  const shownEdit = (event: MatrixEvent, finish?: MatrixEvent) =>
    finish && (getEditedEvent(event.getId()!, event, thread?.timelineSet) ?? finish);
  const knownReplies = [
    ...rawReplies,
    ...cachedSubmissionEvents,
    thread?.replyToEvent,
    bundledSubmission,
    getRetainedThreadSummaryReply(thread),
  ];
  // A root fetched earlier keeps the server's previews of that moment. Once this device knows a
  // newer thread event, or a newer revision of the bundle's latest one, its reply is out of date.
  const bundleLatest = bundle.latest;
  const outgrown =
    !!bundleLatest &&
    [...knownReplies, summaryReply].some(
      (event) =>
        !!event &&
        (event.getId() === bundleLatest.id
          ? getThreadPreviewRevisionTs(event) > bundleLatest.ts
          : getThreadReplyActivityTs(event, finishOf(event)) > bundleLatest.ts)
    );
  const bundledReplyFolded =
    !!bundle.reply &&
    knownReplies.some(
      (event) => !!event && event.getId() === bundle.reply?.getId() && isFolded(event)
    );
  const visibleBundledReply =
    outgrown || bundledReplyFolded || rootChildIds.has(bundle.reply?.getId())
      ? undefined
      : bundle.reply;
  let loadedPreviewEvent: MatrixEvent | undefined;
  let loadedPreview: ThreadPreview | undefined;
  let loadedActivityTs = -Infinity;
  for (let i = replyEvents.length - 1; i >= 0; i -= 1) {
    const candidate = replyEvents[i]!;
    const finish = finishOf(candidate);
    const ts = getThreadReplyActivityTs(candidate, finish);
    if (ts <= loadedActivityTs) continue;
    const preview = resolveRenderableReplyPreview(
      candidate,
      viewerUserId,
      shownEdit(candidate, finish)
    );
    if (preview) {
      loadedPreviewEvent = candidate;
      loadedPreview = preview;
      loadedActivityTs = ts;
    }
  }
  // The SDK restores the bundled reply before loading the thread timeline.
  // Use it for presentation without treating one event as the full reply count. Like the server's
  // bundled reply, it replaces a cached copy of the reply older than its newest revision.
  const bundledReply = visibleBundledReply ?? summaryReply;
  const bundledFinish = bundledReply && finishOf(bundledReply);
  const bundledActivityTs = bundledReply && getThreadReplyActivityTs(bundledReply, bundledFinish);
  const bundledRevisionTs = bundledReply
    ? Math.max(getThreadPreviewRevisionTs(bundledReply), bundledActivityTs ?? 0)
    : 0;
  // A cached prompt from a secret request that has since folded must not outlive its folding edit
  // and shadow an older agent reply; cached answers predating the request (< event.getTs()), from
  // another sender, or genuinely newer after the fold (> revisionTs) still win.
  const cachedSupersededBy = (predicate: (event: MatrixEvent) => boolean) =>
    cachedReplyTs !== undefined &&
    knownReplies.some(
      (event) =>
        !!event &&
        predicate(event) &&
        (!fallbackLastSenderId || fallbackLastSenderId === event.getSender()) &&
        event.getTs() <= cachedReplyTs &&
        getThreadPreviewRevisionTs(event) >= cachedReplyTs
    );
  const cachedFallback =
    cachedSupersededBy(isFolded) || cachedSupersededBy((event) => rootChildIds.has(event.getId()))
      ? undefined
      : {
          previewText: fallbackLatestReplyPreviewText,
          replyTs: fallbackLatestReplyTs,
          lastSenderId: fallbackLastSenderId,
        };
  const bundledReplyPreview =
    (!cachedFallback?.previewText ||
      (cachedReplyTs !== undefined && bundledRevisionTs > cachedReplyTs)) &&
    bundledReply &&
    isVisibleThreadReplyEvent(bundledReply, room) &&
    (!loadedPreviewEvent ||
      (bundledReply.getId() === loadedPreviewEvent.getId()
        ? bundledRevisionTs >
          Math.max(getThreadPreviewRevisionTs(loadedPreviewEvent), loadedActivityTs)
        : (bundledActivityTs ?? 0) > loadedActivityTs))
      ? resolveRenderableReplyPreview(
          bundledReply,
          viewerUserId,
          shownEdit(bundledReply, bundledFinish)
        )
      : undefined;
  const candidatePreviewEvent = bundledReplyPreview ? bundledReply : loadedPreviewEvent;
  const candidatePreview = bundledReplyPreview ?? loadedPreview;
  const candidateRevisionTs = bundledReplyPreview
    ? bundledRevisionTs
    : loadedPreviewEvent &&
      Math.max(getThreadPreviewRevisionTs(loadedPreviewEvent), loadedActivityTs);
  const preferCachedReply =
    visibleBundledReply &&
    cachedFallback?.previewText &&
    cachedReplyTs !== undefined &&
    (candidateRevisionTs === undefined || cachedReplyTs > candidateRevisionTs);
  const latestPreviewEvent = preferCachedReply ? undefined : candidatePreviewEvent;
  const latestPreview = preferCachedReply ? undefined : candidatePreview;
  // A cached preview keeps its own sender: a newer reply not shown yet (one still encrypted) did
  // not write it (P2-e2ee-F005).
  const lastEvent = preferCachedReply
    ? undefined
    : (latestPreviewEvent ??
      (cachedFallback?.previewText
        ? undefined
        : replyEvents.findLast(
            (event) => !!getThreadParticipantSenderId(event) && !isFolded(event)
          )));
  const lastSenderId =
    getThreadParticipantSenderId(lastEvent) ??
    cachedFallback?.lastSenderId ??
    fallbackParticipantIds?.find(
      (candidateId) =>
        !!candidateId &&
        (!rootChildIds.size ||
          candidateId !== root?.getSender() ||
          replyEvents.some((event) => event.getSender() === candidateId))
    );
  let resolvedMemberDisplayName: string | undefined;
  if (lastSenderId) {
    if (memberDisplayNameCache) {
      if (memberDisplayNameCache.has(lastSenderId)) {
        resolvedMemberDisplayName = memberDisplayNameCache.get(lastSenderId);
      } else {
        resolvedMemberDisplayName = getMemberDisplayName(room, lastSenderId);
        memberDisplayNameCache.set(lastSenderId, resolvedMemberDisplayName);
      }
    } else {
      resolvedMemberDisplayName = getMemberDisplayName(room, lastSenderId);
    }
  }
  const lastSenderDisplayName = lastSenderId
    ? (resolvedMemberDisplayName ?? lastSenderId)
    : undefined;
  const primary = resolveThreadPrimaryPresentation({
    room,
    threadRootId,
    rootEvent,
    thread,
    preferredSummaryInfo,
    preferredPreviewText: preferredRootPreviewText,
    rootSubmissionCaption: rootCaption ?? null,
    bundledPreviews: bundle,
  });
  const visibleMessageCount = getVisibleThreadMessageCount(
    thread,
    fallbackMessageCount,
    rawReplies
  );
  const latestReplyPreviewText = latestPreview?.text ?? cachedFallback?.previewText;
  const latestReplyPreviewLocalization = latestPreview?.localization;

  return {
    ...primary,
    latestReplyPreviewText,
    latestReplyTs: latestPreviewEvent ? candidateRevisionTs : cachedFallback?.replyTs,
    ...(latestReplyPreviewLocalization ? { latestReplyPreviewLocalization } : {}),
    lastSenderId,
    lastSenderDisplayName,
    displayedReplyCount,
    messageCount:
      typeof primary.summaryInfo?.messageCount === 'number'
        ? Math.max(primary.summaryInfo.messageCount, visibleMessageCount)
        : visibleMessageCount,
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
