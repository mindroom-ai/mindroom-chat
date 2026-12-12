import { useLayoutEffect, useRef } from 'react';
import { RelationType, type Room } from 'matrix-js-sdk';
import { getRoomMessageSentNotificationEventId } from '../../event-store/timeline/roomMessageSent';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getMessageRelation } from '../../matrix/send/composeMessageRelation';
import type { IReplyDraft } from '../roomInputDrafts';
import { PollEditorDialog } from '../../messages/content/PollEditorDialog';
import type { PollDraft } from '../../event-store/polls/pollTypes';
import { sendPollStart } from '../../event-store/polls/pollActions';

type CreatePollDialogProps = {
  room: Room;
  destination: string;
  threadId?: string;
  threadingEnabled: boolean;
  replyDraft?: IReplyDraft;
  initialQuestion?: string;
  onClose(): void;
  onReplyConsumed?: (context: { roomId: string; replyDraft: IReplyDraft }) => void;
  onRoomMessageSent?: (eventId: string) => boolean | void;
};

/** Creates a poll in this composer's room, thread, or explicit reply context. */
export function CreatePollDialog({
  room,
  destination,
  threadId,
  threadingEnabled,
  replyDraft,
  initialQuestion,
  onClose,
  onReplyConsumed,
  onRoomMessageSent,
}: CreatePollDialogProps) {
  const mx = useMatrixClient();
  const callbacks = useRef({ onClose, onRoomMessageSent, onReplyConsumed });
  const session = useRef<symbol | undefined>(undefined);

  useLayoutEffect(() => {
    callbacks.current = { onClose, onRoomMessageSent, onReplyConsumed };
  }, [onClose, onRoomMessageSent, onReplyConsumed]);

  // A submitted Matrix send continues, but its UI callbacks belong to this committed destination.
  useLayoutEffect(() => {
    session.current = Symbol();
    return () => {
      session.current = undefined;
    };
  }, [mx, destination]);

  const handleSubmit = async (draft: PollDraft) => {
    const submittedSession = session.current;
    if (!submittedSession) return;
    const relation = getMessageRelation(replyDraft?.eventId, replyDraft?.relation, threadId, {
      allowThreadRelation: threadingEnabled,
    });
    const destinationThread =
      relation?.rel_type === RelationType.Thread ? relation.event_id : undefined;
    const eventId = await sendPollStart(mx, room, draft, {
      threadId: destinationThread ?? null,
      relation,
    });
    if (session.current !== submittedSession) return;
    const sentId = getRoomMessageSentNotificationEventId({
      eventId,
      relation,
      replyDraft,
      threadId,
    });
    callbacks.current.onClose();
    if (replyDraft) callbacks.current.onReplyConsumed?.({ roomId: room.roomId, replyDraft });
    if (sentId) callbacks.current.onRoomMessageSent?.(sentId);
  };

  return (
    <PollEditorDialog
      key={`${mx.getUserId()}:${destination}`}
      mode="create"
      initialQuestion={initialQuestion}
      onSubmit={handleSubmit}
      onClose={onClose}
    />
  );
}
