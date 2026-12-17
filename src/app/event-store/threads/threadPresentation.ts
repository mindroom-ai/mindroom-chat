import type { MatrixEvent } from 'matrix-js-sdk/lib/models/event';
import type { Room } from 'matrix-js-sdk/lib/models/room';
import type { TFunction } from 'i18next';
import {
  ENCRYPTED_MESSAGE_PREVIEW,
  localizeThreadPreview,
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
  isPreviewFallback,
  isThreadEventRemoved,
  mergeThreadSources,
  resolveThreadRevision,
  threadPreviewSource,
  type ThreadRevision,
  type ThreadRevisionPage,
  type ThreadSource,
} from './threadRevision';
import { isFoldedSecretRequestEvent } from '../../matrix/protocol/secretRequestPreview';
import {
  hasPendingQuietDecryption,
  isTrustedQuietProgress,
} from '../../matrix/protocol/silentScheduleRun';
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
  /** Selected preview evidence, including clearing edits. */
  rootSource?: ThreadSource;
  captionSource?: ThreadSource;
  replySource?: ThreadSource;
  /** Resolved originals without a core preview, not history or checkpoint evidence. */
  textlessReplyIds?: readonly string[];
};

type ResolveThreadSummaryInfoOptions = {
  bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
  page?: ThreadRevisionPage;
  fallbackSummaryInfo?: ThreadSummaryInfo;
  preferredSummaryInfo?: ThreadSummaryInfo;
  room?: Room;
  thread?: VisibleThreadEventCollectionLike | null;
};

export const resolveThreadSummaryInfo = ({
  bundledPreviews,
  page,
  fallbackSummaryInfo,
  preferredSummaryInfo,
  thread,
  room = thread?.room,
}: ResolveThreadSummaryInfoOptions): ThreadSummaryInfo | undefined => {
  const isRemoved = (id?: string) =>
    !!id && (room ? isThreadEventRemoved(room, id, page) : !!page?.removed?.includes(id));
  const latest = thread?.replyToEvent;
  const { title, fallbackTitle } = bundledPreviews ?? {};
  const infos = [
    ...getThreadSummaryInfosFromEventSources(
      latest && isVisibleThreadReplyEvent(latest, room) && !(room && isRemoved(latest.getId()))
        ? [latest]
        : undefined
    ),
    fallbackTitle && getThreadSummaryEventInfo(fallbackTitle),
    title && getThreadSummaryEventInfo(title),
    preferredSummaryInfo,
    fallbackSummaryInfo,
    ...getThreadSummaryInfosFromEventSources(thread?.events, thread?.timeline),
  ];
  return pickLatestThreadSummaryInfo(
    ...infos.filter((info) => !isRemoved(info?.eventId) && !isRemoved(info?.replacingEventId))
  );
};

type ResolveThreadRootPreviewTextOptions = {
  room: Room;
  rootEvent?: MatrixEvent;
  rootRevision?: ThreadRevision;
  page?: ThreadRevisionPage;
  threadRootId: string;
};

// Keep the failed event's identity in history, not the SDK error or the translated label.
const failedSource = (
  room: Room,
  event?: MatrixEvent | null,
  page?: ThreadRevisionPage
): ThreadSource | undefined => {
  if (!event?.isDecryptionFailure?.()) return undefined;
  const eventId = event.getId();
  if (!eventId || isThreadEventRemoved(room, eventId, page)) return undefined;
  return { eventId, senderId: event.getSender(), encrypted: true, unreadable: true };
};

const displayPreview = (source?: ThreadSource) =>
  source?.unreadable ? ENCRYPTED_MESSAGE_PREVIEW : source;

const resolveRootSource = ({
  room,
  threadRootId,
  rootEvent,
  rootRevision,
  page,
}: ResolveThreadRootPreviewTextOptions) => {
  if (page?.removed?.includes(threadRootId)) return undefined;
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
  const event = revision?.event ?? rootEvent;
  if (
    event &&
    ((!revision?.shown && hasPendingQuietDecryption(event, room)) ||
      (revision?.content && isTrustedQuietProgress(event, room, revision.content)))
  )
    return undefined;
  return revision ? threadPreviewSource(revision) : failedSource(room, rootEvent, page);
};

export const resolveThreadRootPreviewText = (options: ResolveThreadRootPreviewTextOptions) =>
  displayPreview(resolveRootSource(options))?.text;

type PrimaryOptions = ResolveThreadRootPreviewTextOptions & ResolveThreadSummaryInfoOptions;

const primarySources = (options: PrimaryOptions) => {
  const { room, rootEvent, thread, bundledPreviews } = options;
  const bundle = bundledPreviews ?? getBundledThreadPreviews(room, rootEvent ?? thread?.rootEvent);
  return {
    root: resolveRootSource(options),
    summaryInfo: resolveThreadSummaryInfo({ ...options, bundledPreviews: bundle }),
  };
};

const primaryPresentation = ({ root, summaryInfo }: ReturnType<typeof primarySources>) => {
  const preview = displayPreview(root);
  return {
    summaryInfo,
    summaryText: summaryInfo?.summaryText,
    rootPreviewText: preview?.text,
    rootSource: root?.unreadable ? undefined : root,
    ...(preview?.localization && { rootPreviewLocalization: preview.localization }),
  };
};

/** The title and root fallback shared by cards and title-only consumers. */
export const resolveThreadPrimaryPresentation = (options: PrimaryOptions) =>
  primaryPresentation(primarySources(options));

/** Last usable evidence for a card, not an alternate rendered record. */
export type ThreadPreviewEvidence = {
  root?: ThreadRevision;
  caption?: ThreadSource;
  reply?: ThreadRevision;
  detachedCaption?: MatrixEvent;
  sender?: { id: string; name?: string };
};

type ResolveThreadPresentationSnapshotOptions = ResolveThreadSummaryInfoOptions & {
  historyReply?: ThreadSource;
  fallbackMessageCount?: number;
  exactMessageCount?: number;
  minimumMessageCount?: number;
  fallbackParticipantIds?: string[];
  room: Room;
  rootEvent?: MatrixEvent;
  rootCaptionId?: string;
  rootMemberIds?: ReadonlySet<string>;
  relatedReplies?: {
    originalTextByFile: ReadonlyMap<string, MatrixEvent>;
    peers: readonly MatrixEvent[];
  };
  threadRootId: string;
  visibleReplyEvents?: MatrixEvent[];
  /** Per-pass member display-name memo shared across records in one room build. */
  memberDisplayNameCache?: Map<string, string | undefined>;
  evidence?: ThreadPreviewEvidence;
};

/** History and cards select the same sources before turning failures into display labels. */
export const resolveThreadPresentationSources = ({
  room,
  threadRootId,
  thread,
  rootEvent,
  rootCaptionId,
  rootMemberIds,
  relatedReplies,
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
  evidence,
}: ResolveThreadPresentationSnapshotOptions) => {
  const viewerUserId = room.myUserId || undefined;
  const isSendPart = (id = '') =>
    rootMemberIds?.has(id) || relatedReplies?.originalTextByFile.has(id);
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
  // A text owner can have newer copies in another SDK segment or a retained Classic page.
  let owners: Map<string, Set<MatrixEvent>> | undefined;
  if (relatedReplies) {
    owners = new Map();
    for (const owner of relatedReplies.originalTextByFile.values())
      owners.set(owner.getId()!, new Set([owner]));
    for (const peer of relatedReplies.peers) owners.get(peer.getId()!)?.add(peer);
  }
  const remaining = new Set([
    selected?.source.eventId,
    historyReply?.eventId,
    rootCaptionId,
    ...extras.map((e) => e?.getId()),
    ...(owners?.keys() ?? []),
  ]);
  let caption: ThreadSource | undefined;
  let reply: ThreadSource | undefined;
  let fallback: ThreadSource | undefined;
  let fallbackSender: string | undefined;
  let textlessReplyIds: string[] | undefined;
  const consider = (id: string, loaded?: MatrixEvent) => {
    const extra = remaining.delete(id);
    const isCaption = id === rootCaptionId;
    if (!isCaption && (id === threadRootId || isSendPart(id))) return;
    // An ordinary edit cannot move an older loaded event ahead of the displayed reply.
    const activity = loaded && getThreadReplyActivityTs(loaded, finishOf(loaded));
    if (!extra && reply && activity !== undefined && activity <= (reply.ts ?? 0)) return;
    const owner = owners?.get(id);
    const copies = extra ? [loaded, ...extras, ...known, ...(owner ?? [])] : [loaded];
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
      // Classic also retains edits in room relations before the SDK has a thread.
      thread?.timelineSet ?? (owner ? room.getUnfilteredTimelineSet() : undefined),
      page
    );
    if (isCaption) {
      if (revision && !revision.source.unreadable) caption = threadPreviewSource(revision);
      return;
    }
    const event = revision
      ? revision.event
      : copies.find((copy) => copy?.getId() === id && copy.isDecryptionFailure?.());
    if (
      event &&
      (!isVisibleThreadReplyEvent(event, room) ||
        (!revision?.shown && hasPendingQuietDecryption(event, room)) ||
        (revision?.content && isTrustedQuietProgress(event, room, revision.content)) ||
        isFoldedSecretRequestEvent(event, viewerUserId, room, revision?.content) ||
        isThreadSummaryContent(revision?.content ?? {}))
    )
      return;
    if (loaded) fallbackSender ??= getThreadParticipantSenderId(loaded);
    const ts = event
      ? event === loaded
        ? activity
        : getThreadReplyActivityTs(event, finishOf(event))
      : revision?.source.ts;
    if (reply && (ts ?? 0) <= (reply.ts ?? 0)) return;
    const preview = revision ? threadPreviewSource(revision) : failedSource(room, event, page);
    if (!preview) return;
    if (!isPreviewFallback(preview)) reply = { ...preview, ts };
    else if (preview.unreadable) {
      if (!fallback || (ts ?? 0) > (fallback.ts ?? 0)) fallback = { ...preview, ts };
    } else if (revision?.event) {
      // Signals alone choose the renderer. Remember which originals passed revision and role checks.
      (textlessReplyIds ??= []).push(id);
    }
  };
  for (let i = replyEvents.length - 1; i >= 0; i -= 1) {
    const event = replyEvents[i]!;
    consider(event.getId()!, event);
  }
  for (const id of remaining) if (id) consider(id);

  reply ??= fallback;
  const lastSenderId =
    reply?.senderId ??
    (reply ? undefined : fallbackSender) ??
    (onlyRootParts ? undefined : fallbackParticipantIds?.find((candidateId) => !!candidateId));
  const primary = primarySources({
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
    caption,
    reply,
    textlessReplyIds,
    lastSenderId,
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

export const resolveThreadPresentationSnapshot = (
  options: ResolveThreadPresentationSnapshotOptions
): ThreadPresentationSnapshot => {
  const { room, memberDisplayNameCache, evidence } = options;
  const sources = resolveThreadPresentationSources(options);
  const { caption, textlessReplyIds, lastSenderId, messageCount } = sources;
  const reply = sources.reply?.unreadable ? undefined : sources.reply;
  const preview = displayPreview(sources.reply);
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
  return {
    ...primaryPresentation(sources),
    ...(caption && { captionSource: caption }),
    ...(caption?.text && {
      rootPreviewText: caption.text,
      rootPreviewLocalization: caption.localization,
    }),
    latestReplyPreviewText: preview?.text,
    ...(reply && { replySource: reply }),
    ...(textlessReplyIds && { textlessReplyIds }),
    latestReplyTs: reply?.edit ? Math.max(reply.ts ?? 0, reply.edit.ts) : reply?.ts,
    ...(preview?.localization && { latestReplyPreviewLocalization: preview.localization }),
    lastSenderId,
    lastSenderDisplayName,
    messageCount,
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
