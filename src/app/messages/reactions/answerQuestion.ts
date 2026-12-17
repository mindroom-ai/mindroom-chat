import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  getBundledThreadPreviews,
  type ThreadBundleEvidence,
} from '../../event-store/threads/threadBundledPreviews';
import { resolveThreadRevision } from '../../event-store/threads/threadRevision';
import {
  readInteractiveQuestion,
  readRoomQuestionAnswer,
  type InteractiveQuestion,
} from '../../matrix/protocol/interactiveQuestion';
import { toggleReaction } from './reactionToggle';

export type AnswerQuestionResult = 'sent' | 'answered' | 'stale';

/** React only to the displayed question, unless someone has already answered it. */
export const answerQuestion = async (
  mx: MatrixClient,
  room: Room,
  threadId: string | undefined,
  question: InteractiveQuestion & { eventId: string; editId?: string; event?: MatrixEvent },
  key: string,
  bundle?: ThreadBundleEvidence
): Promise<AnswerQuestionResult> => {
  const { eventId } = question;
  const thread = threadId ? room.getThread?.(threadId) : undefined;
  const root = thread?.rootEvent ?? (threadId ? room.findEventById?.(threadId) : undefined);
  const bundled = root && getBundledThreadPreviews(room, root).reply;
  const projected = bundle && root && getBundledThreadPreviews(room, root, bundle).reply;
  const revision = resolveThreadRevision(
    room,
    eventId,
    [
      room.findEventById?.(eventId),
      question.event,
      thread?.replyToEvent,
      bundled,
      bundle?.sdkReply,
      projected,
    ],
    undefined,
    thread?.timelineSet ?? room.getUnfilteredTimelineSet()
  );
  if (!revision?.event || !revision.content) return 'stale';
  const shown = { event: revision.event, edit: revision.shown };
  const current = readInteractiveQuestion(revision.content, shown.event.getOriginalContent());
  if (!current) return 'stale';
  // A winner's numbered choice belongs to the current options, not the ones on the clicked row.
  if (readRoomQuestionAnswer(room, eventId, current, mx.getUserId() ?? undefined, shown))
    return 'answered';
  if (
    shown.edit?.getId() !== question.editId ||
    !current.options.some((option) => option.key === key) ||
    current.text !== question.text ||
    current.options.length !== question.options.length ||
    current.options.some(({ key: currentKey, label, selectionKey }, index) => {
      const option = question.options[index];
      return (
        option?.key !== currentKey || option.label !== label || option.selectionKey !== selectionKey
      );
    })
  )
    return 'stale';
  await toggleReaction(mx, { room, threadId, targetEventId: eventId, key });
  return 'sent';
};
