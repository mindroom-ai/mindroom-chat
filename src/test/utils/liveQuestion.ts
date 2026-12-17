import { MatrixEvent } from 'matrix-js-sdk';
import type { InteractiveQuestion, LiveQuestion } from '../../app/matrix/protocol/interactiveQuestion';

/** An already decoded question for tests of Activity and thread presentation. */
export function liveQuestionFixture(
  eventId: string,
  senderId: string,
  prompt: InteractiveQuestion = { text: 'Which option?', options: [] }
): LiveQuestion {
  const event = new MatrixEvent({ event_id: eventId, sender: senderId, type: 'm.room.message' });
  return { kind: 'live', revision: { event, eventId, revisionId: eventId, senderId }, prompt };
}
