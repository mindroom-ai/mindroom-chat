// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { ReceiptType, RoomEvent } from 'matrix-js-sdk';
import { synthesizeReceipt } from 'matrix-js-sdk/lib/models/read-receipt';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { EventReaders } from './EventReaders.tsx';
import { AVERY, ME, SAM, message, readerRoom } from './test-utils/readerRoom';

afterEach(cleanup);

const setup = () => {
  const { mx, room, join } = readerRoom();
  const target = message('$message', 1);
  room.getUnfilteredTimelineSet().addLiveEvent(target, { addToState: false });
  const show = (readers?: string[]) =>
    render(
      <MatrixClientProvider value={mx}>
        <EventReaders room={room} eventId="$message" readers={readers} requestClose={vi.fn()} />
      </MatrixClientProvider>
    );
  return { room, target, join, show };
};

it('explains an empty list and updates for receipts and lazy-loaded members', async () => {
  const { room, target, join, show } = setup();
  room.addReceipt(synthesizeReceipt(SAM, target, ReceiptType.Read));
  const listeners = room.listenerCount(RoomEvent.Receipt);
  const { unmount } = show();
  expect(screen.getByRole('heading', { name: 'Read by' })).toBeDefined();
  expect(screen.getByText('No visible read receipts yet.')).toBeDefined();
  expect(screen.getByText(/public read receipt reached this message or later/)).toBeDefined();
  expect(screen.queryByText(/unread/i)).toBeNull();

  const scans = vi.spyOn(room, 'getJoinedMembers');
  await act(async () => {
    room.addReceipt(synthesizeReceipt(AVERY, target, ReceiptType.Read));
    room.addReceipt(synthesizeReceipt(ME, target, ReceiptType.ReadPrivate));
  });
  expect(scans).toHaveBeenCalledTimes(1);
  expect(screen.getByText('Avery')).toBeDefined();
  expect(screen.getByText(AVERY)).toBeDefined();
  expect(screen.queryByText(ME)).toBeNull();
  expect(screen.queryByText(SAM)).toBeNull();
  expect(screen.queryByText('No visible read receipts yet.')).toBeNull();

  await act(async () => join(SAM, 'Sam'));
  expect(screen.getByText('Sam')).toBeDefined();
  expect(screen.getByText(SAM)).toBeDefined();
  expect(screen.getByText(/private or disabled read receipts/)).toBeDefined();
  unmount();
  expect(room.listenerCount(RoomEvent.Receipt)).toBe(listeners);
});

it('uses the supplied readers without subscribing or scanning the room', () => {
  const { room, show } = setup();
  const subscribe = vi.spyOn(room, 'on');
  const members = vi.spyOn(room, 'getMembers');
  const joined = vi.spyOn(room, 'getJoinedMembers');
  show([AVERY]);
  expect(screen.getByText('Avery')).toBeDefined();
  expect(screen.getByText(AVERY)).toBeDefined();
  expect(subscribe).not.toHaveBeenCalled();
  expect(joined).not.toHaveBeenCalled();
  expect(members).not.toHaveBeenCalled();
});
