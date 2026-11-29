// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { MatrixClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../../lib/hooks/useScreenSize';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { AllThreadsComposer } from './AllThreadsComposer';
import { ALL_THREADS_SCOPE, type ThreadRoomItem } from './roomCatalog';

vi.mock('../../composer/RoomInput', () => ({
  RoomInput: ({
    roomId,
    onRoomMessageSent,
  }: {
    roomId: string;
    onRoomMessageSent: (eventId: string) => void;
  }) => (
    <button type="button" onClick={() => onRoomMessageSent('$sent:example.org')}>
      Send to {roomId}
    </button>
  ),
}));

afterEach(cleanup);

it('offers and sends only to surviving destinations after the chosen room is excluded', () => {
  const client = Object.assign(new EventEmitter(), {
    getSafeUserId: () => '@example:example.org',
  }) as unknown as MatrixClient;
  const rooms = ['!alpha', '!beta'].map((roomId): ThreadRoomItem => ({
    room: { roomId } as Room,
    name: roomId,
    badgeLabel: roomId,
    kind: 'room',
    ancestorSpaceIds: [],
    accentColor: '#123456',
  }));
  const onThreadCreated = vi.fn();
  const roomsById = new Map(rooms.map((item) => [item.room.roomId, item]));
  const dock = (activeRoomIds: string[]) => (
    <MatrixClientProvider value={client}>
      <ScreenSizeProvider value={ScreenSize.Desktop}>
        <AllThreadsComposer
          scope={ALL_THREADS_SCOPE}
          rooms={rooms}
          roomsById={roomsById}
          activeRoomIds={activeRoomIds}
          fileDropContainerRef={{ current: null }}
          onThreadCreated={onThreadCreated}
        />
      </ScreenSizeProvider>
    </MatrixClientProvider>
  );
  const view = render(dock(['!alpha', '!beta']));
  fireEvent.click(screen.getByRole('button', { name: '!beta' }));
  expect(screen.getByRole('button', { name: 'Send to !beta' })).toBeTruthy();
  view.rerender(dock(['!alpha']));
  expect(screen.queryByRole('button', { name: /!beta/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Send to !alpha' }));
  expect(onThreadCreated).toHaveBeenCalledExactlyOnceWith('!alpha', '$sent:example.org');
  view.rerender(dock([]));
  expect(screen.queryByRole('button', { name: /^Send/ })).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('No rooms in the current scope.');
});
