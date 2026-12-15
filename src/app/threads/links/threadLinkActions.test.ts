import {
  createClient,
  EventStatus,
  MatrixError,
  MatrixEvent,
  PendingEventOrdering,
  Room,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { startLinkedThread } from './threadLinkActions';

it('discards the failed first-message echo before the form can retry', async () => {
  const userId = '@reader:example.org';
  const roomId = '!room:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId, {
    pendingEventOrdering: PendingEventOrdering.Detached,
  });
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  const root = new MatrixEvent({
    event_id: '$root',
    type: 'm.room.message',
    room_id: roomId,
    sender: userId,
    origin_server_ts: 1,
    content: { msgtype: 'm.text', body: 'The original thread' },
  });
  threadLinkIndex(mx).record(root);
  const cancel = vi.spyOn(mx, 'cancelPendingEvent');
  const send = vi
    .spyOn(mx.http, 'authedRequest')
    .mockRejectedValueOnce(new MatrixError({ errcode: 'M_FORBIDDEN', error: 'Send failed' }, 403))
    .mockResolvedValueOnce({ event_id: '$newRoot' });
  const source = { roomId, threadId: '$root', event: root };

  await expect(startLinkedThread(mx, source, 'A new conversation')).rejects.toThrow('Send failed');
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(cancel.mock.calls[0]?.[0].status).toBe(EventStatus.CANCELLED);
  expect(room.getPendingEvents()).toEqual([]);

  await expect(startLinkedThread(mx, source, 'A new conversation')).resolves.toEqual({
    event_id: '$newRoot',
  });
  expect(send).toHaveBeenCalledTimes(2);
  expect(send.mock.calls[0]?.[1]).not.toEqual(send.mock.calls[1]?.[1]);
  expect(room.getPendingEvents().map((event) => event.getId())).toEqual(['$newRoot']);
});
