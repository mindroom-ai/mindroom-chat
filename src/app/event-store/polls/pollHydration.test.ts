import { ClientEvent, MatrixEventEvent, Relations, RelationType, RoomEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { findPollObserver, observePoll } from './pollHydration';
import { derivePollResults } from './pollTally';
import {
  alice,
  bob,
  draft,
  end,
  event,
  pollId,
  setupPoll,
  vote,
} from './__tests__/pollTestFixtures';

const page = (events: ReturnType<typeof event>[], nextBatch: string | null = null) => ({
  events,
  nextBatch,
  originalEvent: null,
  prevBatch: null,
});

it('shares one load, paints existing relations immediately, and inspects every end across pages', async () => {
  const { mx, room, root } = setupPoll();
  const local = vote('$local', bob, 2, ['hill']);
  room.relations.aggregateChildEvent(local);
  const request = vi
    .spyOn(mx, 'relations')
    .mockResolvedValueOnce(page([end('$unauthorized', bob, 4), end('$later', alice, 8)], 'next'))
    .mockResolvedValueOnce(page([end('$earliest', alice, 5), vote('$late', bob, 6, ['park'])]));
  const refresh = vi.fn();
  const close = observePoll(mx, room, pollId, root, refresh);
  const close2 = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  expect(observer?.getSnapshot().events).toContain(local);
  await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
  expect(request).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenLastCalledWith(
    room.roomId,
    pollId,
    RelationType.Reference,
    undefined,
    expect.objectContaining({ from: 'next' })
  );
  expect(room.polls.has(pollId)).toBe(true);
  const candidateEvents = observer?.getSnapshot().events ?? [];
  expect(
    derivePollResults({ parsedStart: draft, rootEvent: root, room, viewerId: bob, candidateEvents })
  ).toMatchObject({
    isEnded: true,
    myAnswers: ['hill'],
  });
  close();
  close2();
  await vi.waitFor(() => expect(findPollObserver(room, pollId)).toBeUndefined());
  expect(mx.listenerCount(ClientEvent.Event)).toBe(0);
  expect(root.listenerCount(MatrixEventEvent.Replaced)).toBe(0);
});

it('retains partial data across a failure, retries, and cancels a later request after unmount', async () => {
  const { mx, room, root } = setupPoll();
  const local = vote('$local', bob, 2, ['hill']);
  const request = vi
    .spyOn(mx, 'relations')
    .mockResolvedValueOnce(page([local], 'next'))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(page([local]));
  const closed = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  await vi.waitFor(() => expect(observer?.getSnapshot().loadFailed).toBe(true));
  expect(observer?.getSnapshot().events).toContain(local);
  observer?.retry();
  await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
  request.mockImplementationOnce(
    (_room, _poll, _relation, _type, options) =>
      new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), {
          once: true,
        });
      })
  );
  observer?.retry();
  const signal = request.mock.calls.at(-1)?.[4]?.abortSignal;
  closed();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
});

it('publishes SDK collection changes, live events and detached redactions', async () => {
  const { mx, room, root } = setupPoll();
  vi.spyOn(room.currentState, 'maySendRedactionForEvent').mockReturnValue(true);
  const former = vote('$previous', bob, 2, ['hill']);
  vi.spyOn(mx, 'relations').mockResolvedValue(page([former]));
  await room.processPollEvents([root]);
  const poll = room.polls.get(pollId);
  if (!poll) throw new Error('No SDK poll');
  poll.responses = new Relations('m.reference', 'org.matrix.msc3381.poll.response', mx);
  const closed = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  const results = () =>
    derivePollResults({
      parsedStart: draft,
      rootEvent: root,
      room,
      viewerId: bob,
      candidateEvents: observer?.getSnapshot().events ?? [],
    });
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['hill']));
  const updated = vote('$updated', bob, 3, ['river']);
  await poll.responses.addEvent(updated);
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['river']));
  await poll.responses.removeEvent(updated);
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['hill']));
  const live = vote('$live', bob, 4, ['park']);
  mx.emit(ClientEvent.Event, live);
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['park']));
  room.emit(
    RoomEvent.Redaction,
    event({ type: 'm.room.redaction', redacts: '$live', sender: bob }),
    room
  );
  await vi.waitFor(() => expect(results().myAnswers).toEqual(['hill']));
  closed();
});

it('updates a currently undecryptable reference when its keys arrive', async () => {
  const { mx, room, root } = setupPoll();
  const sealed = event({
    event_id: '$sealed',
    sender: bob,
    type: 'm.room.encrypted',
    content: {
      'm.relates_to': { rel_type: 'm.reference', event_id: pollId },
      ciphertext: 'sample',
    },
  });
  await sealed.attemptDecryption({
    decryptEvent: async () => {
      throw new Error('missing key');
    },
  } as never);
  vi.spyOn(mx, 'relations').mockResolvedValue(page([sealed]));
  const closed = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  const results = () =>
    derivePollResults({
      parsedStart: draft,
      rootEvent: root,
      room,
      viewerId: bob,
      candidateEvents: observer?.getSnapshot().events ?? [],
    });
  await vi.waitFor(() => expect(results().undecryptableCount).toBe(1));
  const clear = vote('$sealed', bob, 3, ['river']);
  await sealed.attemptDecryption(
    {
      decryptEvent: async () => ({
        clearEvent: { type: clear.getType(), content: clear.getContent() },
      }),
    } as never,
    { isRetry: true }
  );
  await vi.waitFor(() =>
    expect(results()).toMatchObject({ undecryptableCount: 0, myAnswers: ['river'] })
  );
  closed();
  await vi.waitFor(() => expect(sealed.listenerCount(MatrixEventEvent.Decrypted)).toBe(0));
});
