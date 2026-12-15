// @vitest-environment jsdom
import { fireEvent, render, screen } from '@testing-library/react';
import { createClient, MatrixError, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import '../../ui/__tests__/kitSetup';
import { ThreadLinkPicker } from './ThreadLinkPicker';

const networkError = new Error('Private response detail');
const matrixError = (errcode: string, httpStatus: number) =>
  new MatrixError({ errcode, error: networkError.message }, httpStatus);
const retry = 'Could not complete the action. Try again.';
const invalid = 'Choose a different thread in a room you can use.';

it.each([
  ['directory network failure', 'alias', networkError, retry],
  ['event server failure', 'id', matrixError('M_UNKNOWN', 503), retry],
  ['unknown alias', 'alias', matrixError('M_NOT_FOUND', 404), invalid],
  ['forbidden event', 'id', matrixError('M_FORBIDDEN', 403), invalid],
  ['malformed link', 'malformed', networkError, invalid],
] as const)('shows the right message for %s', async (_name, kind, error, message) => {
  const userId = '@reader:example.org';
  const roomId = '!room:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  room.updateMyMembership('join');
  mx.store.storeRoom(room);
  threadLinkIndex(mx).record(
    new MatrixEvent({
      event_id: '$source',
      room_id: roomId,
      sender: userId,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Source thread' },
    })
  );
  vi.spyOn(mx, 'getRoomIdForAlias').mockRejectedValue(error);
  vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(error);

  render(
    <MatrixClientProvider value={mx}>
      <ThreadLinkPicker room={room} threadId="$source" onClose={vi.fn()} />
    </MatrixClientProvider>
  );
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Or paste a thread link' });
  const destination = kind === 'alias' ? '%23directory:example.org' : roomId;
  const href = kind === 'malformed' ? 'not a link' : `https://matrix.to/#/${destination}/$target`;
  fireEvent.change(input, { target: { value: href } });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Link thread' });
  fireEvent.click(submit);

  await screen.findByText(message);
  expect(input.value).toBe(href);
  expect(submit.disabled).toBe(false);
  expect(screen.queryByText(networkError.message)).toBeNull();
});
