import { useCallback, useState } from 'react';
import { RelationType, type Room } from 'matrix-js-sdk';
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
  onRoomMessageSent,
}: CreatePollDialogProps) {
  const mx = useMatrixClient();
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string>();

  const handleSubmit = useCallback(
    async (draft: PollDraft) => {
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
        if (!destinationThread) onRoomMessageSent?.(eventId);
        onClose();
      } catch {
        setSubmitError(pollComposerStrings.sendError);
      } finally {
        setSubmitting(false);
      }
    },
    [mx, onClose, onRoomMessageSent, replyDraft, room, threadingEnabled, threadId]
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
