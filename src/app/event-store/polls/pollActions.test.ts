import { ClientEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { sendPollEdit, sendPollEnd, sendPollStart, sendPollVote } from './pollActions';
import { findPollObserver, observePoll } from './pollHydration';
import { alice, bob, draft, pollId, setupPoll, vote } from './__tests__/pollTestFixtures';

const watch = () => {
  const context = setupPoll();
  const { mx, room, root } = context;
  vi.spyOn(mx, 'relations').mockResolvedValue({
    events: [],
    nextBatch: null,
    originalEvent: root,
    prevBatch: null,
  });
  vi.spyOn(room.currentState, 'maySendEvent').mockReturnValue(true);
  const stop = observePoll(mx, room, pollId, root, vi.fn());
  const observer = findPollObserver(room, pollId);
  return { ...context, stop, observer };
};

it('sends poll starts to the selected thread and returns the server ID', async () => {
  const { mx, room } = setupPoll();
  const send = vi.spyOn(mx, 'sendEvent').mockResolvedValue({ event_id: '$sent' });
  await expect(sendPollStart(mx, room, draft, { threadId: '$thread' })).resolves.toBe('$sent');
  expect(send).toHaveBeenCalledWith(
    room.roomId,
    '$thread',
    'org.matrix.msc3381.poll.start',
    expect.objectContaining({
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: '$thread',
        is_falling_back: true,
        'm.in_reply_to': { event_id: '$thread' },
      },
    }),
    expect.any(String)
  );
});

it('sends vote retractions directly to the poll, with optimistic rollback on failure', async () => {
  const { mx, room, observer, stop } = watch();
  const send = vi.spyOn(mx, 'sendEvent').mockRejectedValue(new Error('offline'));
  const request = sendPollVote(mx, room, pollId, []);
  expect(observer?.getSnapshot().vote?.answers).toEqual([]);
  await expect(request).rejects.toThrow('offline');
  expect(observer?.getSnapshot().vote).toBeUndefined();
  expect(send).toHaveBeenCalledWith(
    room.roomId,
    null,
    'org.matrix.msc3381.poll.response',
    {
      'org.matrix.msc3381.poll.response': { answers: [] },
      'm.relates_to': { rel_type: 'm.reference', event_id: pollId },
    },
    expect.any(String)
  );
  stop();
});

it('keeps the acknowledged optimistic choice until sync echoes it', async () => {
  const { mx, room, observer, stop } = watch();
  vi.spyOn(mx, 'sendEvent').mockResolvedValue({ event_id: '$sent' });
  await sendPollVote(mx, room, pollId, ['river']);
  expect(observer?.getSnapshot().vote?.eventId).toBe('$sent');
  mx.emit(ClientEvent.Event, vote('$sent', alice, 3, ['river']));
  await vi.waitFor(() => expect(observer?.getSnapshot().vote).toBeUndefined());
  stop();
});

it('checks concurrent responses at edit time and rolls back a failed close', async () => {
  const { mx, room, root, observer, stop } = watch();
  const send = vi
    .spyOn(mx, 'sendEvent')
    .mockResolvedValueOnce({ event_id: '$edit' })
    .mockRejectedValue(new Error('offline'));
  await vi.waitFor(() => expect(observer?.getSnapshot().responsesLoaded).toBe(true));
  await sendPollEdit(mx, room, root, draft);
  expect(send).toHaveBeenCalledWith(
    room.roomId,
    null,
    root.getType(),
    expect.objectContaining({ 'm.relates_to': { rel_type: 'm.replace', event_id: pollId } }),
    expect.any(String)
  );
  mx.emit(ClientEvent.Event, vote('$arriving', bob, 4, []));
  await expect(sendPollEdit(mx, room, root, draft)).rejects.toThrow('can no longer be edited');
  const request = sendPollEnd(mx, room, pollId);
  expect(observer?.getSnapshot().end).toBeDefined();
  await expect(request).rejects.toThrow('offline');
  expect(observer?.getSnapshot().end).toBeUndefined();
  stop();
});
