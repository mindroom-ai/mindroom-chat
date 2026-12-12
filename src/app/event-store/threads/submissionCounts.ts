import { isRecord } from '../../lib/isRecord';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { readSubmissionMarker, SUBMISSION_CONTENT_KEY } from '../../matrix/protocol/submission';
import { isThreadSummaryContent, isThreadSummaryEvent } from '../../matrix/protocol/threadSummary';
import { MatrixEvent, type Room } from 'matrix-js-sdk';
import { getBundledThreadPreviews } from './threadBundledPreviews';
import {
  distinctNonRedactedSubmissionEvents,
  getRootSubmissionGroup,
  getSubmissionCaption,
  isRoomSubmissionUpload,
  planSubmissions,
} from './submissionGroups';
import {
  getPreferredVisibleThreadReplyEvents,
  getVisibleThreadMessageCount,
  hasLoadedEveryThreadReply,
  isVisibleThreadReplyEvent,
  type VisibleThreadEventCollectionLike,
} from './threadUtils';

const getBundledLatestForProjection = (
  room: Room | undefined,
  root: MatrixEvent | undefined,
  includeTitle = false
) => {
  const summary: unknown = root?.getUnsigned?.()?.['m.relations']?.['m.thread'];
  const latest = isRecord(summary) ? summary.latest_event : undefined;
  if (
    !root ||
    !isRecord(latest) ||
    typeof latest.event_id !== 'string' ||
    !isRecord(latest.content) ||
    (!latest.content[SUBMISSION_CONTENT_KEY] &&
      !(includeTitle && isThreadSummaryContent(latest.content))) ||
    (room && isKnownRedactedEventId(room, latest.event_id))
  )
    return;
  return new MatrixEvent({ ...latest, room_id: root.getRoomId() });
};

export const getBundledSubmissionReply = (
  room: Room | undefined,
  root: MatrixEvent | undefined
) => {
  const reply = room && getBundledThreadPreviews(room, root).reply;
  return reply && readSubmissionMarker(reply) ? reply : getBundledLatestForProjection(room, root);
};

/** Only these cached events can change the display-only submission reduction. */
export const isSubmissionCountEvidence = (event: MatrixEvent): boolean =>
  !!readSubmissionMarker(event) || isThreadSummaryEvent(event);

export const getThreadSubmissionDisplay = (
  root: MatrixEvent | undefined,
  replyEvents: readonly MatrixEvent[],
  bundled?: MatrixEvent | null
) => {
  const known = distinctNonRedactedSubmissionEvents([...replyEvents, bundled]);
  const conversation = known.filter((event) => !isThreadSummaryEvent(event));
  const group = getRootSubmissionGroup(root, conversation);
  const rootChildIds = new Set(
    group?.members.flatMap((event) => (event === root ? [] : [event.getId()]))
  );
  const replies = conversation.filter((event) => !rootChildIds.has(event.getId()));
  const foldedReplies = planSubmissions(replies).reduce(
    (total, group) => total + group.members.length - 1,
    0
  );
  return {
    rootChildIds,
    rootCaption: group?.caption,
    rootAttachments: group?.attachments ?? (root && isRoomSubmissionUpload(root) ? [root] : []),
    knownReduction: rootChildIds.size + foldedReplies,
    knownTitleCount: known.length - conversation.length,
    visibleLogicalReplyCount: replies.length - foldedReplies,
  };
};

/** Leave an owner's existing count intact when no submission is known to reduce it. */
export const projectThreadSubmission = (
  root: MatrixEvent | undefined,
  thread: VisibleThreadEventCollectionLike | null | undefined,
  fallbackCount?: number,
  {
    room = thread?.room,
    replyEvents = getPreferredVisibleThreadReplyEvents(thread),
    cachedReplies = [],
    bundledPreviews,
    roomSubmissionMembers,
  }: {
    room?: Room;
    replyEvents?: MatrixEvent[];
    cachedReplies?: readonly MatrixEvent[];
    bundledPreviews?: ReturnType<typeof getBundledThreadPreviews>;
    roomSubmissionMembers?: readonly MatrixEvent[];
  } = {}
) => {
  const complete = hasLoadedEveryThreadReply(thread);
  const rootEvent = root ?? thread?.rootEvent;
  const bundle = bundledPreviews ?? (room && getBundledThreadPreviews(room, rootEvent));
  const observations = complete
    ? replyEvents
    : [
        ...replyEvents,
        ...[
          thread?.replyToEvent,
          bundle?.title,
          bundle?.reply,
          getBundledLatestForProjection(room, rootEvent, true),
          ...cachedReplies,
        ].filter((event): event is MatrixEvent => {
          if (!event) return false;
          const id = event.getId();
          return (
            !!id &&
            isVisibleThreadReplyEvent(event, room) &&
            (!room || !isKnownRedactedEventId(room, id))
          );
        }),
      ];
  const display = getThreadSubmissionDisplay(rootEvent, observations);
  const { knownReduction, knownTitleCount, visibleLogicalReplyCount } = display;
  const displayedReplyCount = !knownReduction
    ? undefined
    : complete
      ? visibleLogicalReplyCount
      : Math.max(
          visibleLogicalReplyCount,
          getVisibleThreadMessageCount(thread, fallbackCount, replyEvents) -
            knownReduction -
            knownTitleCount
        );
  return {
    rootChildIds: display.rootChildIds,
    rootCaption: display.rootCaption ?? getSubmissionCaption(roomSubmissionMembers),
    rootAttachments: display.rootAttachments,
    displayedReplyCount,
    observations,
  };
};

export const getFoldedThreadReplyCount = (...args: Parameters<typeof projectThreadSubmission>) =>
  projectThreadSubmission(...args).displayedReplyCount;
