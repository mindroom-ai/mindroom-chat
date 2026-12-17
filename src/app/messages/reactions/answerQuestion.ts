import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  readRoomQuestionAnswer,
  type InteractiveQuestion,
} from '../../matrix/protocol/interactiveQuestion';
import { getBundledThreadPreviews } from '../../event-store/threads/threadBundledPreviews';
import { resolveThreadRevision } from '../../event-store/threads/threadRevision';
import { toggleReaction } from './reactionToggle';

/**
 * Answers an agent's question with one of its options, by reacting with the option's key as
 * MindRoom asks. A question takes one answer: once anyone gave one, nothing is sent, so a second
 * click never takes it back or adds another. Returns whether an answer reaction was added.
 */
export const answerQuestion = async (
  mx: MatrixClient,
  room: Room,
  threadId: string | undefined,
  question: InteractiveQuestion & { eventId: string; event?: MatrixEvent },
  key: string
): Promise<boolean> => {
  const { eventId } = question;
  const thread = threadId ? room.getThread?.(threadId) : undefined;
  const bundled = thread?.rootEvent && getBundledThreadPreviews(room, thread.rootEvent).reply;
  const timeline = thread?.timelineSet ?? room.getUnfilteredTimelineSet();
  const revision = resolveThreadRevision(
    room,
    eventId,
    [room.findEventById?.(eventId), question.event, thread?.replyToEvent, bundled],
    undefined,
    timeline
  );
  const shown = revision?.event && { event: revision.event, edit: revision.shown };
  if (readRoomQuestionAnswer(room, eventId, question, mx.getUserId() ?? undefined, shown))
    return false;
  // Without an answer the user has no option reaction there to take back: this adds one.
  return (await toggleReaction(mx, { room, threadId, targetEventId: eventId, key })) === 'added';
};
