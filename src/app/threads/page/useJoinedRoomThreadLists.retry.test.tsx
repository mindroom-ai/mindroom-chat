// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { createClient, MatrixError, Room } from 'matrix-js-sdk';
import { act } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { useJoinedRoomThreadLists } from './useJoinedRoomThreadLists';

vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('honors the first-page backoff when the global visit lists a single room', async () => {
  vi.useFakeTimers();
  const me = '@grower:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: me });
  vi.mocked(useMatrixClient).mockReturnValue(mx);
  const room = new Room('!orchard:example.org', mx, me);
  mx.store.storeRoom(room);
  vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
  const requests = vi.spyOn(room, 'fetchRoomThreads').mockResolvedValue(undefined);
  requests.mockRejectedValueOnce(
    new MatrixError({ errcode: 'M_LIMIT_EXCEEDED', retry_after_ms: 4000 }, 429)
  );
  const { result } = renderHook(() =>
    useJoinedRoomThreadLists(true, [room.roomId], true, 'all-threads')
  );
  await act(async () => vi.advanceTimersByTimeAsync(0));
  expect(requests).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(3999));
  expect(requests).toHaveBeenCalledTimes(1);
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(requests).toHaveBeenCalledTimes(2);
  expect(result.current).toBe(true);
});
