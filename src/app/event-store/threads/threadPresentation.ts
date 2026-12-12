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
import {
  compareReplacementRevision,
  isKnownRedactedEventId,
  type ReplacementRevision,
} from '../../matrix/eventRevision';
import { isFoldedSecretRequestEvent } from '../../matrix/protocol/secretRequestPreview';
import { getEditedEvent, getLatestMessageContent, getMemberDisplayName } from '../../matrix/room';
import {
  getRetainedThreadSummaryReply,
  getThreadSummaryReply,
} from '../../matrix/client/unopenedThreadEdits';
import { getBundledThreadPreviews, getThreadPreviewRevisionTs } from './threadBundledPreviews';
import { getFinishingEdit, getThreadReplyActivityTs } from './streamFinish';
import {
  getCompactThreadRootPreviewInfo,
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
  /** Matrix revisions that actually supplied the displayed text (not the newest thread event). */
  rootEdit?: ReplacementRevision;
  replySource?: { eventId: string; edit?: ReplacementRevision; encrypted: boolean };
};

const revisionOf = (edit: MatrixEvent | undefined): ReplacementRevision | undefined => {
  const eventId = edit?.getId();
  return edit && eventId ? { eventId, ts: edit.getTs() } : undefined;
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

const resolveRootPreview = ({
  room,
  threadRootId,
  rootEvent,
  preferredPreviewText,
}: ResolveThreadRootPreviewTextOptions) => {
  if (preferredPreviewText && !hasLikelyIncompleteStreamingBody(preferredPreviewText)) {
    return { rootPreviewText: preferredPreviewText };
  }
  const compact = getCompactThreadRootPreviewInfo(rootEvent, { eventId: threadRootId, room });
  const fallbackPreviewText =
    compact?.previewText ?? getVisibleThreadEventBodyPreviewText(rootEvent);
  const rootPreviewText = pickPreferredThreadRootPreviewText({
    preferredPreviewText,
    fallbackPreviewText,
  });
  return {
    rootPreviewText,
    rootEdit:
      rootPreviewText && rootPreviewText === fallbackPreviewText
        ? revisionOf(compact?.editedEvent ?? rootEvent?.replacingEvent?.() ?? undefined)
        : undefined,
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
  const rootPreviewLocalization = getThreadPreviewLocalization(
    getEventPreviewContent(rootEvent),
    rootPreview.rootPreviewText
  );
  return {
    summaryInfo,
    summaryText: summaryInfo?.summaryText,
    ...rootPreview,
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

/** Last usable evidence for a card, not an alternate rendered record. */
export type ThreadPreviewEvidence = {
  root?: { text?: string; edit?: ReplacementRevision };
  reply?: {
    text: string;
    ts?: number;
    senderId?: string;
    source: NonNullable<ThreadPresentationSnapshot['replySource']>;
  };
  detachedReply?: MatrixEvent;
  sender?: { id: string; name?: string };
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
  /** Per-pass member display-name memo shared across records in one room build. */
  memberDisplayNameCache?: Map<string, string | undefined>;
  evidence?: ThreadPreviewEvidence;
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
  fallbackLatestReplyTs,
  fallbackLastActivityTs,
  bundledPreviews,
  memberDisplayNameCache,
  evidence,
}: ResolveThreadPresentationSnapshotOptions): ThreadPresentationSnapshot => {
  const viewerUserId = room.myUserId || undefined;
  const isFolded = (event: MatrixEvent) => isFoldedSecretRequestEvent(event, viewerUserId, room);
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
  const bundledReplyFolded =
    !!bundle.reply &&
    knownReplies.some(
      (event) => !!event && event.getId() === bundle.reply?.getId() && isFolded(event)
    );
  const visibleBundledReply = outgrown || bundledReplyFolded ? undefined : bundle.reply;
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
  const cachedFallback = cachedSupersededByFoldedSecret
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
  let latestPreviewEvent = bundledReplyPreview ? bundledReply : loadedPreviewEvent;
  let latestPreview = bundledReplyPreview ?? loadedPreview;
  let latestTs = bundledReplyPreview
    ? bundledRevisionTs
    : loadedPreviewEvent &&
      Math.max(getThreadPreviewRevisionTs(loadedPreviewEvent), loadedActivityTs);
  const detached = evidence?.detachedReply;
  const saved = evidence?.reply;
  const blocked = (id: string) =>
    isKnownRedactedEventId(room, id) ||
    knownReplies.some((event) => event?.getId() === id && isFolded(event));
  const revision = (event: MatrixEvent) =>
    shownEdit(event, finishOf(event)) ?? event.replacingEvent?.() ?? undefined;
  const takesPrecedence = (
    id: string,
    ts: number | undefined,
    edit: ReplacementRevision | undefined
  ) =>
    !latestPreviewEvent ||
    (latestPreviewEvent.getId() === id
      ? compareReplacementRevision(edit, revisionOf(revision(latestPreviewEvent))) > 0
      : (ts ?? 0) > (latestTs ?? 0));
  const detachedId = detached?.getId();
  if (detached && detachedId && !blocked(detachedId) && isVisibleThreadReplyEvent(detached, room)) {
    const ts = getThreadPreviewRevisionTs(detached);
    if (takesPrecedence(detachedId, ts, revisionOf(revision(detached)))) {
      const preview = resolveRenderableReplyPreview(
        detached,
        viewerUserId,
        shownEdit(detached, finishOf(detached))
      );
      if (preview) {
        latestPreviewEvent = detached;
        latestPreview = preview;
        latestTs = ts;
      }
    }
  }
  const stored =
    saved &&
    !blocked(saved.source.eventId) &&
    takesPrecedence(saved.source.eventId, saved.ts, saved.source.edit)
      ? saved
      : undefined;
  const preferCachedReply =
    visibleBundledReply &&
    cachedFallback?.previewText &&
    cachedReplyTs !== undefined &&
    (latestTs === undefined || cachedReplyTs > latestTs);
  if (preferCachedReply || stored) {
    latestPreviewEvent = undefined;
    latestPreview = undefined;
  }
  // An older cached preview keeps its own sender, not that of a newer unreadable reply.
  const lastEvent =
    preferCachedReply || stored
      ? undefined
      : (latestPreviewEvent ??
        (cachedFallback?.previewText
          ? undefined
          : replyEvents.findLast(
              (event) => !!getThreadParticipantSenderId(event) && !isFolded(event)
            )));
  const lastSenderId =
    getThreadParticipantSenderId(lastEvent) ??
    stored?.senderId ??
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
    ? (resolvedMemberDisplayName ??
      (evidence?.sender?.id === lastSenderId ? evidence.sender.name : undefined) ??
      lastSenderId)
    : undefined;
  const primary = resolveThreadPrimaryPresentation({
    room,
    threadRootId,
    rootEvent,
    thread,
    preferredSummaryInfo,
    preferredPreviewText: preferredRootPreviewText,
    bundledPreviews: bundle,
  });
  const storedRoot = evidence?.root;
  if (
    storedRoot?.text !== undefined &&
    (!primary.rootPreviewText || compareReplacementRevision(storedRoot.edit, primary.rootEdit) > 0)
  ) {
    primary.rootPreviewText = storedRoot.text;
    primary.rootEdit = storedRoot.edit;
    delete primary.rootPreviewLocalization;
  }
  const visibleMessageCount = getVisibleThreadMessageCount(
    thread,
    fallbackMessageCount,
    replyEvents
  );
  const latestReplyPreviewText = latestPreview?.text ?? stored?.text ?? cachedFallback?.previewText;
  const latestReplyPreviewLocalization = latestPreview?.localization;
  const replyId = latestPreviewEvent?.getId?.();
  const replyEdit = latestPreviewEvent && revision(latestPreviewEvent);

  return {
    ...primary,
    latestReplyPreviewText,
    ...(stored && { replySource: stored.source }),
    ...(replyId &&
      latestPreviewEvent && {
        replySource: {
          eventId: replyId,
          edit: revisionOf(replyEdit),
          encrypted: !!(latestPreviewEvent.isEncrypted?.() || replyEdit?.isEncrypted?.()),
        },
      }),
    latestReplyTs: latestPreviewEvent ? latestTs : (stored?.ts ?? cachedFallback?.replyTs),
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
