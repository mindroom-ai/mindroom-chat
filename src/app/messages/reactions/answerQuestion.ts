import type { MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import {
  readRoomQuestionAnswer,
  type InteractiveQuestion,
} from '../../matrix/protocol/interactiveQuestion';
import { getEditedEvent } from '../../matrix/room';
import { toggleReaction } from './reactionToggle';

/**
 * Answers an agent's question with one of its options, by reacting with the option's key as
 * MindRoom asks. A question takes one answer: once anyone gave one, nothing is sent, so a second
 * click never takes it back or adds another.
 */
export const answerQuestion = async (
  mx: MatrixClient,
  room: Room,
  threadId: string | undefined,
  question: InteractiveQuestion & { eventId: string; event?: MatrixEvent },
  key: string
): Promise<void> => {
  const { eventId } = question;
  const thread = threadId ? room.getThread?.(threadId) : undefined;
  const event =
    room.findEventById?.(eventId) ??
    question.event ??
    (thread?.replyToEvent?.getId() === eventId ? thread.replyToEvent : undefined);
  const timeline = thread?.timelineSet ?? room.getUnfilteredTimelineSet();
  const shown = event && { event, edit: getEditedEvent(eventId, event, timeline) };
  if (readRoomQuestionAnswer(room, eventId, question, mx.getUserId() ?? undefined, shown)) return;
  // Without an answer the user has no option reaction there to take back: this adds one.
  await toggleReaction(mx, { room, threadId, targetEventId: question.eventId, key });
};
