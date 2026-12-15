// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { createClient, MatrixError, MatrixEvent, Room } from 'matrix-js-sdk';
import { expect, it, onTestFinished, vi } from 'vitest';
import { threadLinkIndex } from '../../event-store/thread-links/threadLinkIndex';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import '../../ui/__tests__/kitSetup';
import { deferred } from '../open/test-utils/deferred';
import { ThreadLinkPicker } from './ThreadLinkPicker';

vi.unmock('../../ui/glass/GlassPrimitives');

const networkError = new Error('Private response detail');
const matrixError = (errcode: string, httpStatus: number) =>
  new MatrixError({ errcode, error: networkError.message }, httpStatus);
const retry = 'Could not complete the action. Try again.';
const invalid = 'Choose a different thread in a room you can use.';

const setup = () => {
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
  return { mx, room };
};

const openPicker = ({ mx, room }: ReturnType<typeof setup>, size = ScreenSize.Desktop) => {
  function Harness() {
    const [open, setOpen] = useState(true);
    return (
      open && <ThreadLinkPicker room={room} threadId="$source" onClose={() => setOpen(false)} />
    );
  }
  render(
    <ScreenSizeProvider value={size}>
      <MatrixClientProvider value={mx}>
        <Harness />
      </MatrixClientProvider>
    </ScreenSizeProvider>
  );
};

const submitPaste = (href: string) => {
  const input = screen.getByRole<HTMLInputElement>('textbox', { name: 'Or paste a thread link' });
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Link thread' });
  fireEvent.change(input, { target: { value: href } });
  fireEvent.click(submit);
  return { input, submit };
};

it.each([
  ['directory network failure', 'alias', networkError, retry],
  ['event server failure', 'id', matrixError('M_UNKNOWN', 503), retry],
  ['unknown alias', 'alias', matrixError('M_NOT_FOUND', 404), invalid],
  ['forbidden event', 'id', matrixError('M_FORBIDDEN', 403), invalid],
  ['malformed link', 'malformed', networkError, invalid],
] as const)('shows the right message for %s', async (_name, kind, error, message) => {
  const fixture = setup();
  const { mx, room } = fixture;
  vi.spyOn(mx.http, 'authedRequest').mockRejectedValue(error);
  vi.spyOn(mx, 'fetchRoomEvent').mockRejectedValue(error);
  openPicker(fixture);
  const destination = kind === 'alias' ? '%23directory:example.org' : room.roomId;
  const href = kind === 'malformed' ? 'not a link' : `https://matrix.to/#/${destination}/$target`;
  const { input, submit } = submitPaste(href);

  await screen.findByText(message);
  expect(input.value).toBe(href);
  expect(submit.disabled).toBe(false);
  expect(screen.queryByText(networkError.message)).toBeNull();
});

const aliasLink = 'https://matrix.to/#/%23directory:example.org/$target';

it('releases the picker for retry when the directory fetch stalls', async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const fixture = setup();
  const fetch = vi.spyOn(fixture.mx.http, 'fetch').mockReturnValue(new Promise(() => {}));
  openPicker(fixture);
  const { input, submit } = submitPaste(aliasLink);
  expect(submit.disabled).toBe(true);

  await act(() => vi.advanceTimersByTimeAsync(8_000));

  expect(fetch).toHaveBeenCalledOnce();
  expect(screen.getByText(retry)).toBeTruthy();
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(input.value).toBe(aliasLink);
  expect(submit.disabled).toBe(false);
});

it.each([
  [ScreenSize.Desktop, 'Escape'],
  [ScreenSize.Mobile, 'Close'],
] as const)('dismisses the %s picker with %s during a directory fetch', async (size, gesture) => {
  const fixture = setup();
  const response = deferred<Response>();
  const fetch = vi.spyOn(fixture.mx.http, 'fetch').mockReturnValue(response.promise);
  const read = vi.spyOn(fixture.mx, 'fetchRoomEvent');
  const send = vi.spyOn(fixture.mx, 'sendEvent');
  openPicker(fixture, size);
  const { submit } = submitPaste(aliasLink);
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  expect(submit.disabled).toBe(true);

  const close = screen.getByRole('button', { name: 'Close' });
  if (gesture === 'Escape') fireEvent.keyDown(close, { key: 'Escape' });
  else fireEvent.click(close);

  expect(screen.queryByRole('dialog')).toBeNull();
  expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => {
    response.resolve(Response.json({ room_id: fixture.room.roomId }));
  });
  expect(read).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});
