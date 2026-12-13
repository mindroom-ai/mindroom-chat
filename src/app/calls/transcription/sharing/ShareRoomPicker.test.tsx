// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Provider } from 'jotai';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientEvent, MatrixEvent, RoomEvent, RoomStateEvent, SyncState } from 'matrix-js-sdk';
import { ShareRoomPicker, useShareRooms } from './ShareRoomPicker';
import { FIRST, ME, SECOND, SOURCE, encryptRoom, makeClient, makeRoom } from './testFixtures';

afterEach(cleanup);

it('searches without retargeting and reacts to an encryption update, blocking plaintext rows', () => {
  const mx = makeClient();
  const source = makeRoom(mx, SOURCE, 'Source room');
  makeRoom(mx, FIRST, 'Public notes');
  const privateRoom = makeRoom(mx, SECOND, 'Private notes');
  encryptRoom(privateRoom);
  vi.spyOn(mx, 'getAccountData').mockReturnValue(new MatrixEvent({ content: { [ME]: [SECOND] } }));
  const pick = vi.fn();
  function PickerFixture() {
    const { rooms, sourceEncrypted } = useShareRooms(mx, SOURCE);
    return (
      <ShareRoomPicker
        mx={mx}
        rooms={rooms}
        sourceEncrypted={sourceEncrypted}
        selectedId={FIRST}
        onSelect={pick}
      />
    );
  }
  const fixture = () => (
    <Provider>
      <PickerFixture />
    </Provider>
  );
  const activity = vi.spyOn(privateRoom, 'getLastActiveTimestamp');
  const { rerender } = render(fixture());
  expect(activity).toHaveBeenCalled();
  activity.mockClear();
  rerender(fixture());
  expect(activity).not.toHaveBeenCalled();
  act(() => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Syncing);
  });
  expect(activity).not.toHaveBeenCalled();
  act(() => {
    mx.emit(ClientEvent.Sync, SyncState.Syncing, SyncState.Prepared);
  });
  expect(activity).toHaveBeenCalled();
  activity.mockClear();
  act(() => {
    mx.emit(RoomEvent.Name, privateRoom);
  });
  expect(activity).toHaveBeenCalled();

  expect(screen.getByRole('button', { name: 'Public notes' }).getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Public notes' }).disabled).toBe(
    false
  );
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'private' } });
  expect(screen.queryByRole('button', { name: 'Public notes' })).toBeNull();
  expect(screen.getByText(/^Destination:/).textContent).toBe('Destination: Public notes');
  expect(pick).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: /Private notes.*DM.*Encrypted/ }));
  expect(pick).toHaveBeenCalledExactlyOnceWith(SECOND);
  pick.mockClear();
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: '' } });
  act(() => {
    encryptRoom(source);
    const state = source.currentState.getStateEvents('m.room.encryption', '')!;
    mx.emit(RoomStateEvent.Events, state, source.currentState, null);
  });
  expect(screen.getByText(/only be shared to an encrypted room/)).toBeTruthy();
  const plaintext = screen.getByRole<HTMLButtonElement>('button', { name: 'Public notes' });
  expect(plaintext.disabled).toBe(true);
  fireEvent.click(plaintext);
  expect(pick).not.toHaveBeenCalled();
  expect(screen.getByRole('button', { name: /Source room.*Current room.*Encrypted/ })).toBeTruthy();
});
