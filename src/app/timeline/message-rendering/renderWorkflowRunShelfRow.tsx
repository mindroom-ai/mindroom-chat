import type { MatrixEvent, Room } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { getMxIdLocalPart } from '../../matrix/matrix';
import { getMemberDisplayName, getPendingEdits } from '../../matrix/room';
import type { MessageLayout } from '../../preferences/settings';
import { MessageAside } from '../../messages/layout/MessageAside';
import { WorkflowRunShelf } from '../../messages/workflow-run/WorkflowRunShelf';
import type { WorkflowRunShelfGroup } from '../../messages/workflow-run/workflowRunShelves';
import { forkPrefixThreadId, rowEditTimelineSet } from '../forkPrefixTimelineSet';
import type { TimelineMessageRow } from './types';

/** Draw the shelf at its anchor, capturing replacements even for members without a mounted row. */
export const renderWorkflowRunShelfRow = ({
  row,
  group,
  room,
  messageLayout,
  threadId,
  forkPrefixEventIds,
  renderedEvents,
  renderMember,
}: {
  row: TimelineMessageRow;
  group: WorkflowRunShelfGroup;
  room: Room;
  messageLayout: MessageLayout;
  threadId?: string;
  forkPrefixEventIds?: ReadonlySet<string>;
  renderedEvents: MatrixEvent[];
  renderMember: (row: TimelineMessageRow, receipt: ReactNode, visible: boolean) => ReactNode;
}) => {
  for (const { event, eventId } of group.members) {
    const prefix = forkPrefixThreadId(event, eventId, forkPrefixEventIds);
    const set = rowEditTimelineSet(room, prefix, row.timelineSet);
    renderedEvents.push(event, ...getPendingEdits(eventId, event, set));
  }
  const { event, eventId } = row;
  const prefixThreadId = forkPrefixThreadId(event, eventId, forkPrefixEventIds);
  const sender = group.members[0].record.sender;
  return (
    <MessageAside key={eventId} data-message-item={row.index} messageLayout={messageLayout} spaced>
      <WorkflowRunShelf
        group={group}
        roomId={room.roomId}
        threadId={prefixThreadId ?? threadId}
        readOnly={prefixThreadId !== undefined}
        senderName={getMemberDisplayName(room, sender) ?? getMxIdLocalPart(sender) ?? sender}
        renderMember={({ event: member, eventId: memberId }, receipt, visible) =>
          renderMember(
            {
              ...row,
              event: member,
              eventId: memberId,
              collapse: true,
              previousEventId: undefined,
            },
            receipt,
            visible
          )
        }
      />
    </MessageAside>
  );
};
