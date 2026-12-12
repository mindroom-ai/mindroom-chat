import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { RelationType, type Room } from 'matrix-js-sdk';
import { getRoomMessageSentNotificationEventId } from '../../event-store/timeline/roomMessageSent';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { getMessageRelation } from '../../matrix/send/composeMessageRelation';
import type { IReplyDraft } from '../roomInputDrafts';
import { PollEditorDialog } from '../../messages/content/PollEditorDialog';
import type { PollDraft } from '../../event-store/polls/pollTypes';
import { sendPollStart } from '../../event-store/polls/pollActions';
import { pollComposerStrings } from './strings';

type CreatePollDialogProps = {
  room: Room;
  roomId: string;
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
  roomId,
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
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string>();

  useLayoutEffect(() => {
    callbacks.current = { onClose, onRoomMessageSent, onReplyConsumed };
  }, [onClose, onRoomMessageSent, onReplyConsumed]);

  // A submitted Matrix send continues, but its UI callbacks belong to this committed destination.
  useLayoutEffect(() => {
    session.current = Symbol();
    setSubmitting(false);
    setSubmitError(undefined);
    return () => {
      session.current = undefined;
    };
  }, [mx, roomId, threadId, threadingEnabled]);

  const handleSubmit = useCallback(
    async (draft: PollDraft) => {
      const submittedSession = session.current;
      if (!submittedSession) return;
      setSubmitting(true);
      setSubmitError(undefined);
      try {
        const relation = getMessageRelation(replyDraft?.eventId, replyDraft?.relation, threadId, {
          allowThreadRelation: threadingEnabled,
        });
        const destinationThread =
          relation?.rel_type === RelationType.Thread ? relation.event_id : undefined;
        const eventId = await sendPollStart(mx, room, draft, {
          threadId: destinationThread ?? null,
          ...(relation ? { relation } : {}),
        });
        if (session.current !== submittedSession) return;
        const sentId = getRoomMessageSentNotificationEventId({
          eventId,
          relation,
          replyDraft,
          ...(threadId ? { threadId } : {}),
        });
        callbacks.current.onClose();
        if (replyDraft) callbacks.current.onReplyConsumed?.({ roomId, replyDraft });
        if (sentId) callbacks.current.onRoomMessageSent?.(sentId);
      } catch {
        if (session.current === submittedSession) setSubmitError(pollComposerStrings.sendError);
      } finally {
        if (session.current === submittedSession) setSubmitting(false);
      }
    },
    [mx, replyDraft, room, roomId, threadingEnabled, threadId]
  );

  return (
    <PollEditorDialog
      key={`${roomId}:${threadId ?? 'room'}:${replyDraft?.eventId ?? ''}`}
      mode="create"
      initialQuestion={initialQuestion}
      title={pollComposerStrings.dialogTitle}
      submitLabel={pollComposerStrings.submitLabel}
      submitting={submitting}
      submitError={submitError}
      onSubmit={handleSubmit}
      onClose={onClose}
    />
  );
}
