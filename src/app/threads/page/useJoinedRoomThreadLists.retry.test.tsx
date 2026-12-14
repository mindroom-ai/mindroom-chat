// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { createClient, MatrixError, Room } from 'matrix-js-sdk';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { loadRoomThreads } from '../../event-store/threads/roomThreadList';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useJoinedRoomThreadLists } from './useJoinedRoomThreadLists';

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const setup = () => {
  const me = '@grower:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: me });
  vi.mocked(useMatrixClient).mockReturnValue(mx);
  const room = new Room('!orchard:example.org', mx, me);
  mx.store.storeRoom(room);
  vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
  const requests = vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
  return { room, requests };
};

it('honors the first-page backoff when the global visit lists a single room', async () => {
  vi.useFakeTimers();
  const { room, requests } = setup();
  requests.mockRejectedValueOnce(
    new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 4000 }, 429)
  );
  const onListed = vi.fn();
  const { result } = renderHook(() =>
    useJoinedRoomThreadLists(true, [room.roomId], true, 'all-threads', undefined, onListed)
  );
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(requests).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(3999));
  expect(requests).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(requests).toHaveBeenCalledTimes(2);
  expect(result.current).toBe(true);
  expect(onListed).toHaveBeenCalledExactlyOnceWith(room);
});

it.each(['while open', 'while paused'])(
  'ignores warm no-ops but reports a shared refresh that completes %s',
  async (when) => {
    const { room, requests } = setup();
    await loadRoomThreads(room);
    const onListed = vi.fn();
    const onPage = vi.fn();
    const roomIds = [room.roomId];
    const visit = () =>
      renderHook(
        (enabled) =>
          useJoinedRoomThreadLists(
            true,
            roomIds,
            enabled,
            'all-threads',
            undefined,
            onListed,
            onPage
          ),
        { initialProps: true }
      );
    const warm = visit();
    await act(async () => {});
    expect(warm.result.current).toBe(true);
    expect(onPage).not.toHaveBeenCalled();
    expect(onListed).not.toHaveBeenCalled();
    warm.unmount();

    let release!: () => void;
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    requests.mockReturnValueOnce(pending);
    const refresh = loadRoomThreads(room);
    const shared = visit();
    if (when === 'while paused') shared.rerender(false);
    await act(async () => {
      release();
      await refresh;
    });
    if (when === 'while paused') {
      expect(onListed).not.toHaveBeenCalled();
      await act(async () => shared.rerender(true));
    }
    expect(requests).toHaveBeenCalledTimes(2);
    expect(onPage).toHaveBeenCalledTimes(when === 'while open' ? 1 : 0);
    expect(onListed).toHaveBeenCalledExactlyOnceWith(room);
  }
);
