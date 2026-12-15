import {
  ClientEvent,
  createClient,
  EventStatus,
  MatrixError,
  MatrixEvent,
  PendingEventOrdering,
  Room,
} from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { recordThreadLinkHistory } from '../../event-store/thread-links/threadLinkHistory';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { NATIVE_APP_WEB_ORIGIN } from '../../native/nativeAppOrigin';
import { resolvePastedThread, startLinkedThread } from './threadLinkActions';

function setup() {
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
  return { mx, room, roomId, root };
}

it('opens pasted thread links and indexes live backlinks without URL.canParse', async () => {
  const original = Object.getOwnPropertyDescriptor(URL, 'canParse');
  Object.defineProperty(URL, 'canParse', { value: undefined, configurable: true });
  onTestFinished(() => {
    if (original) Object.defineProperty(URL, 'canParse', original);
    else Reflect.deleteProperty(URL, 'canParse');
  });

  const { mx, roomId, root } = setup();
  const visit = new AbortController();
  onTestFinished(() => visit.abort());
  onTestFinished(recordThreadLinkHistory(mx));
  mx.emit(ClientEvent.Event, root);
  mx.emit(
    ClientEvent.Event,
    new MatrixEvent({
      ...root.event,
      event_id: '$citation',
      content: { msgtype: 'm.text', body: `See https://matrix.to/#/${roomId}/$root` },
    })
  );

  const endpoint = { roomId, threadId: '$root' };
  await expect(
    resolvePastedThread(
      mx,
      `${NATIVE_APP_WEB_ORIGIN}/threads/${roomId}?threadId=$root`,
      visit.signal
    )
  ).resolves.toEqual(endpoint);
  expect(threadLinkIndex(mx).connections(endpoint)).toMatchObject([
    { other: { threadId: '$citation' }, evidence: [{ kind: 'reference', there: '$citation' }] },
  ]);
});

it('discards the failed first-message echo before the form can retry', async () => {
  const { mx, room, roomId, root } = setup();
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
