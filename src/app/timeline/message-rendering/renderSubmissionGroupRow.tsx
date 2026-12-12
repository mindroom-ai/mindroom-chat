import type { ReactNode } from 'react';
import type { EventTimelineSet, MatrixEvent, Room } from 'matrix-js-sdk';
import { isKnownRedactedEventId } from '../../matrix/eventRevision';
import { isConfirmedMatrixEventId } from '../../event-store/threads/threadRouteUtils';
import {
  getEditedEvent,
  getEventReactions,
  getLatestMessageContent,
  getPendingEdits,
} from '../../matrix/room';
import { aggregateSubmissionReactions } from '../../messages/reactions/aggregateSubmissionReactions';
import { submissionQuoteTarget, type TimelineReplySource } from '../roomTimelineReplyDraft';
import {
  SubmissionFileControls,
  SubmissionGroupContent,
} from '../../messages/content/SubmissionGroupContent';
import { MessageEditor } from '../../messages/edit/MessageEditor';
import { submissionMemberTimeline, type SubmissionMessageGroup } from '../submissionMessageGroups';

export const getSubmissionRowActions = (
  group: SubmissionMessageGroup,
  room: Room,
  threadId: string | undefined,
  timelineSet: EventTimelineSet,
  canDelete: (event: MatrixEvent) => boolean,
  cachedAnnotations?: ReadonlyMap<string, readonly MatrixEvent[]>
) => {
  const { anchor, caption, members } = group;
  const primary = caption ?? anchor;
  const primaryId = primary.getId()!;
  const timelineSetFor = (member: MatrixEvent) =>
    submissionMemberTimeline(room, member, timelineSet, threadId);
  const contentFor = (member: MatrixEvent) =>
    getLatestMessageContent(
      member,
      getEditedEvent(member.getId()!, member, timelineSetFor(member))
    );
  const shownCaption = caption && { event: caption, content: contentFor(caption) };
  const relations = aggregateSubmissionReactions(
    members.flatMap((member) => {
      const id = member.getId()!;
      const set = timelineSetFor(member);
      return set === timelineSet
        ? [getEventReactions(set, id)]
        : [getEventReactions(set, id), getEventReactions(timelineSet, id)];
    }),
    members.flatMap((member) => cachedAnnotations?.get(member.getId()!) ?? []),
    (id) => isKnownRedactedEventId(room, id)
  );
  const rootId = anchor.getId()!;
  const events = members.filter(
    (member) => isConfirmedMatrixEventId(member.getId()) && canDelete(member)
  );
  return {
    primary,
    primaryId,
    reactionThreadId: primary.threadRootId === primaryId ? null : (primary.threadRootId ?? null),
    relations,
    caption: shownCaption,
    deleteScope: events.length
      ? {
          events,
          keepReplies:
            !!anchor.isThreadRoot || members.some((member) => member.threadRootId === rootId),
        }
      : undefined,
    quote: (startThread: boolean): TimelineReplySource => {
      const target = submissionQuoteTarget(anchor, caption, threadId, startThread);
      const captionId = shownCaption?.event.getId();
      return {
        target,
        content: shownCaption?.content,
        ...(captionId !== target.getId() &&
          isConfirmedMatrixEventId(captionId) && { quoteEventId: captionId }),
        threadRootId: startThread ? (anchor.threadRootId ?? rootId) : undefined,
      };
    },
    timelineSetFor,
    fileControls: (event: MatrixEvent, inCaption = false) => (
      <SubmissionFileControls
        room={room}
        event={event}
        content={contentFor(event)}
        canDelete={canDelete(event)}
        inCaption={inCaption}
      />
    ),
  };
};

export function renderSubmissionGroupRow({
  group,
  room,
  edit,
  finishEdit,
  renderMember,
  renderFileControls,
  renderedEvents,
  timelineSetFor,
}: {
  group: SubmissionMessageGroup;
  room: Room;
  edit: boolean;
  finishEdit: () => void;
  renderMember: (event: MatrixEvent) => ReactNode;
  renderFileControls: (event: MatrixEvent, inCaption?: boolean) => ReactNode;
  renderedEvents: MatrixEvent[];
  timelineSetFor: (event: MatrixEvent) => EventTimelineSet;
}) {
  const { anchor, caption, attachments, inlineFileIds } = group;
  for (const event of group.members) {
    renderedEvents.push(event, ...getPendingEdits(event.getId()!, event, timelineSetFor(event)));
  }
  return (
    <SubmissionGroupContent
      anchorId={anchor.getId()!}
      caption={caption}
      attachments={
        edit ? attachments : attachments.filter((event) => !inlineFileIds.has(event.getId()!))
      }
      renderCaption={(event) =>
        edit ? (
          <MessageEditor room={room} mEvent={event} onDone={finishEdit} />
        ) : (
          <>
            {renderMember(event)}
            {attachments
              .filter((file) => inlineFileIds.has(file.getId()!))
              .map((file) => (
                <div
                  key={file.getId()}
                  data-submission-member-id={file === anchor ? undefined : file.getId()}
                >
                  {renderFileControls(file, true)}
                </div>
              ))}
          </>
        )
      }
      renderAttachment={(event) => (
        <>
          {renderMember(event)}
          {renderFileControls(event)}
        </>
      )}
    />
  );
}
