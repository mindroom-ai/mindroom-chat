// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import type { MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { useLoadedRoomMembers } from './useLoadedRoomMembers';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('shares four load lanes across consumers and coalesces completed loads', async () => {
  vi.useFakeTimers();
  const finish = new Map<string, () => void>();
  const started: string[] = [];
  const mx = {
    getRoom: (roomId: string) => ({
      roomId,
      membersLoaded: () => false,
      loadMembersIfNeeded: () =>
        new Promise<void>((resolve) => {
          started.push(roomId);
          finish.set(roomId, resolve);
        }),
    }),
  } as unknown as MatrixClient;
  const first = renderHook(() => useLoadedRoomMembers(mx, ['a', 'b', 'c', 'd', 'e']));
  const second = renderHook(() => useLoadedRoomMembers(mx, ['a', 'f']));
  await act(async () => undefined);
  expect(started).toEqual(['a', 'b', 'c', 'd']);
  await act(async () => {
    finish.get('a')?.();
    finish.get('b')?.();
  });
  expect(started).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
  act(() => {
    vi.advanceTimersByTime(249);
  });
  expect(first.result.current).toBe(0);
  expect(second.result.current).toBe(0);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(first.result.current).toBe(1);
  expect(second.result.current).toBe(1);
});
