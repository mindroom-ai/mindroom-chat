// @vitest-environment jsdom
import { act, render, renderHook } from '@testing-library/react';
import { useEffect } from 'react';
import type { MatrixClient } from 'matrix-js-sdk';
import { beforeEach, expect, it, vi } from 'vitest';
import { useLoadedRoomMembers } from '../../matrix/hooks/useLoadedRoomMembers';
import { useVisibleThreadMembers } from './useVisibleThreadMembers';

vi.mock('../../matrix/hooks/useLoadedRoomMembers', () => ({
  useLoadedRoomMembers: vi.fn(() => 0),
}));

const load = vi.mocked(useLoadedRoomMembers);
const mx = {} as MatrixClient;
const room = '!room:example.org';
const other = '!other:example.org';
const options = { mx, rooms: [], activeRoomIds: [], paused: false, hydrateForSearch: false };

const mount = (reactStrictMode = false) => {
  const { result } = renderHook(() => useVisibleThreadMembers(options), { reactStrictMode });
  const { onRoomMounted } = result.current;
  function Card({ roomId }: { roomId: string }) {
    useEffect(() => onRoomMounted(roomId), [roomId]);
    return null;
  }
  const { rerender } = render(null, { reactStrictMode });
  return (...cards: [key: string, roomId: string][]) =>
    act(async () => {
      rerender(cards.map(([key, roomId]) => <Card key={key} roomId={roomId} />));
    });
};

beforeEach(() => load.mockClear());

it('renders only when the set of rooms with mounted cards changes', async () => {
  const show = mount();
  load.mockClear();
  await show(['a', room]);
  expect(load.mock.calls).toEqual([[mx, [room]]]);
  load.mockClear();
  await show(['a', room], ['b', room]);
  await show(['b', room]);
  expect(load).not.toHaveBeenCalled();
  await show();
  expect(load.mock.calls).toEqual([[mx, []]]);
});

it('does not render when replacing the only card in a room in the same commit', async () => {
  const show = mount();
  await show(['a', room]);
  load.mockClear();
  await show(['b', room]);
  expect(load).not.toHaveBeenCalled();
  await show();
  expect(load.mock.calls).toEqual([[mx, []]]);
});

it('keeps room membership exact through StrictMode effect replay', async () => {
  const show = mount(true);
  await show(['a', room], ['b', room], ['c', other]);
  expect(load).toHaveBeenLastCalledWith(mx, [room, other]);
  load.mockClear();
  await show(['b', room], ['c', other]);
  expect(load).not.toHaveBeenCalled();
  await show(['b', room]);
  expect(load).toHaveBeenLastCalledWith(mx, [room]);
  await show();
  expect(load).toHaveBeenLastCalledWith(mx, []);
});
