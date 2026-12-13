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
  hasLoadedEveryThreadReply,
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
  rootCaption?: MatrixEvent;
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
  const rootPreviewText = resolveThreadRootPreviewText(options);
  const rootPreviewLocalization = getThreadPreviewLocalization(
    getEventPreviewContent(options.rootCaption ?? rootEvent),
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
  rootCaption?: MatrixEvent;
  rootMemberIds?: ReadonlySet<string>;
  originalTextByFile?: ReadonlyMap<string, MatrixEvent>;
  thread?: VisibleThreadEventCollectionLike | null;
  threadRootId: string;
  visibleReplyEvents?: MatrixEvent[];
  /** Per-pass member display-name memo shared across records in one room build. */
  memberDisplayNameCache?: Map<string, string | undefined>;
};

export const resolveThreadPresentationSnapshot = ({
  room,
  threadRootId,
  thread,
  rootEvent,
  rootCaption,
  rootMemberIds,
  originalTextByFile,
  preferredSummaryInfo,
  preferredRootPreviewText,
  fallbackLatestReplyPreviewText,
  fallbackLastSenderId,
  fallbackMessageCount,
  fallbackParticipantIds,
  visibleReplyEvents,
  fallbackLatestReplyTs,
  fallbackLastActivityTs,
  bundledPreviews,
  memberDisplayNameCache,
}: ResolveThreadPresentationSnapshotOptions): ThreadPresentationSnapshot => {
  const viewerUserId = room.myUserId || undefined;
  const isFolded = (event: MatrixEvent) => isFoldedSecretRequestEvent(event, viewerUserId, room);
  const isSendPart = (id = '') => rootMemberIds?.has(id) || originalTextByFile?.has(id);
  const bundle = bundledPreviews ?? getBundledThreadPreviews(room, rootEvent ?? thread?.rootEvent);
  const cachedReplyTs = fallbackLatestReplyTs ?? fallbackLastActivityTs;
  const replyEvents = visibleReplyEvents ?? getPreferredVisibleThreadReplyEvents(thread);
  const summaryReply = getThreadSummaryReply(thread);
  const finishOf = (event: MatrixEvent) => getFinishingEdit(event, thread ?? undefined);
  const shownEdit = (event: MatrixEvent, finish?: MatrixEvent) =>
    finish && (getEditedEvent(event.getId()!, event, thread?.timelineSet) ?? finish);
  const knownReplies = [
    ...replyEvents,
    thread?.replyToEvent,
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
  const bundledReplyId = bundle.reply?.getId() ?? '';
  const currentBundledReply =
    bundle.reply &&
    !outgrown &&
    !rootMemberIds?.has(bundledReplyId) &&
    !knownReplies.some((event) => event?.getId() === bundledReplyId && isFolded(event))
      ? bundle.reply
      : undefined;
  const bundledFileFolded = originalTextByFile?.has(bundledReplyId);
  let loaded: { event: MatrixEvent; preview: ThreadPreview; activityTs: number } | undefined;
  // Text owners can also come from a loaded older segment or a retained Classic page.
  const previewEvents = originalTextByFile?.size
    ? [...new Set(originalTextByFile.values()), ...replyEvents]
    : replyEvents;
  for (let i = previewEvents.length - 1; i >= 0; i -= 1) {
    const candidate = previewEvents[i]!;
    if (candidate.getId() === threadRootId || isSendPart(candidate.getId())) continue;
    const finish = finishOf(candidate);
    const ts = getThreadReplyActivityTs(candidate, finish);
    if (ts <= (loaded?.activityTs ?? -Infinity)) continue;
    const preview = resolveRenderableReplyPreview(
      candidate,
      viewerUserId,
      shownEdit(candidate, finish)
    );
    if (preview) loaded = { event: candidate, preview, activityTs: ts };
  }
  // The SDK restores the bundled reply before loading the thread timeline.
  // Use it for presentation without treating one event as the full reply count. Like the server's
  // bundled reply, it replaces a cached copy of the reply older than its newest revision.
  const bundledReply =
    (bundledFileFolded ? undefined : currentBundledReply) ??
    (summaryReply && !isSendPart(summaryReply.getId()) ? summaryReply : undefined);
  const bundledFinish = bundledReply && finishOf(bundledReply);
  const bundledActivityTs = bundledReply && getThreadReplyActivityTs(bundledReply, bundledFinish);
  const bundledRevisionTs = bundledReply
    ? Math.max(getThreadPreviewRevisionTs(bundledReply), bundledActivityTs ?? 0)
    : 0;
  const visibleMessageCount = getVisibleThreadMessageCount(
    thread,
    fallbackMessageCount,
    replyEvents
  );
  // A cached preview can predate grouping. If the root's parts account for the whole count,
  // there is no independent reply to show from that cache. Known replies still win below.
  const onlyRootParts = rootMemberIds?.size === visibleMessageCount;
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
  const cachedFallback =
    onlyRootParts || cachedSupersededByFoldedSecret
      ? undefined
      : {
          previewText: fallbackLatestReplyPreviewText,
          replyTs: fallbackLatestReplyTs,
          lastSenderId: fallbackLastSenderId,
        };
  const loadedRevisionTs =
    loaded && Math.max(getThreadPreviewRevisionTs(loaded.event), loaded.activityTs);
  const bundledReplyPreview =
    (!cachedFallback?.previewText ||
      (cachedReplyTs !== undefined && bundledRevisionTs > cachedReplyTs)) &&
    bundledReply &&
    isVisibleThreadReplyEvent(bundledReply, room) &&
    (!loaded ||
      (bundledReply.getId() === loaded.event.getId()
        ? bundledRevisionTs > (loadedRevisionTs ?? 0)
        : (bundledActivityTs ?? 0) > loaded.activityTs))
      ? resolveRenderableReplyPreview(
          bundledReply,
          viewerUserId,
          shownEdit(bundledReply, bundledFinish)
        )
      : undefined;
  const candidateRevisionTs = bundledReplyPreview ? bundledRevisionTs : loadedRevisionTs;
  const retainedOwner = loaded && !replyEvents.includes(loaded.event) ? loaded : undefined;
  // A folded file can still date the cache until the SDK has the complete history.
  const preferCachedReply =
    cachedFallback?.previewText &&
    (retainedOwner && !bundledReplyPreview && fallbackLatestReplyTs !== undefined
      ? fallbackLatestReplyTs > retainedOwner.activityTs
      : currentBundledReply &&
        cachedReplyTs !== undefined &&
        (candidateRevisionTs === undefined || cachedReplyTs > candidateRevisionTs) &&
        (!bundledFileFolded ||
          (isVisibleThreadReplyEvent(currentBundledReply, room) &&
            !hasLoadedEveryThreadReply(thread))));
  const latest = preferCachedReply ? undefined : (bundledReplyPreview ?? loaded?.preview);
  const latestEvent = bundledReplyPreview ? bundledReply : loaded?.event;
  // A cached preview keeps its own sender: a newer reply not shown yet (one still encrypted) did
  // not write it (P2-e2ee-F005).
  const lastEvent =
    (preferCachedReply ? undefined : latestEvent) ??
    (cachedFallback?.previewText
      ? undefined
      : replyEvents.findLast(
          (event) =>
            !!getThreadParticipantSenderId(event) && !isFolded(event) && !isSendPart(event.getId())
        ));
  const lastSenderId =
    getThreadParticipantSenderId(lastEvent) ??
    cachedFallback?.lastSenderId ??
    fallbackParticipantIds?.find((candidateId) => !!candidateId);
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
    rootCaption,
    thread,
    preferredSummaryInfo,
    preferredPreviewText: preferredRootPreviewText,
    bundledPreviews: bundle,
  });
  const latestReplyPreviewText = latest?.text ?? cachedFallback?.previewText;
  const latestReplyPreviewLocalization = latest?.localization;

  return {
    ...primary,
    latestReplyPreviewText,
    latestReplyTs: latest ? candidateRevisionTs : cachedFallback?.replyTs,
    ...(latestReplyPreviewLocalization ? { latestReplyPreviewLocalization } : {}),
    lastSenderId,
    lastSenderDisplayName,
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
