import { createClient, MatrixEvent, Room, type IEvent } from 'matrix-js-sdk';
import {
  buildPollEndContent,
  buildPollResponseContent,
  buildPollStartContent,
} from '../pollProtocol';
import type { PollDraft } from '../pollTypes';

export const alice = '@alice:example.org';
export const bob = '@bob:example.org';
export const chris = '@chris:example.org';
export const mod = '@mod:example.org';
export const pollId = '$poll';
const roomId = '!room:example.org';
export const draft: PollDraft = {
  question: 'Where next?',
  kind: 'disclosed',
  maxSelections: 2,
  answers: [
    { id: 'park', text: 'Park' },
    { id: 'river', text: 'River' },
    { id: 'hill', text: 'Hill' },
  ],
};
export const event = (raw: Partial<IEvent>) =>
  new MatrixEvent({ room_id: roomId, origin_server_ts: 1, ...raw });
export const start = () =>
  event({
    event_id: pollId,
    sender: alice,
    type: 'org.matrix.msc3381.poll.start',
    content: buildPollStartContent(draft),
  });
export const vote = (id: string, sender: string, ts: number, answers: string[]) =>
  event({
    event_id: id,
    sender,
    origin_server_ts: ts,
    type: 'org.matrix.msc3381.poll.response',
    content: buildPollResponseContent(pollId, answers),
  });
export const end = (id: string, sender: string, ts: number) =>
  event({
    event_id: id,
    sender,
    origin_server_ts: ts,
    type: 'org.matrix.msc3381.poll.end',
    content: buildPollEndContent(pollId),
  });
export const setupPoll = () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: alice });
  const room = new Room(roomId, mx, alice);
  return { mx, room, root: start() };
};
