// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { ROOM_ID } from './fixtures.test.shared';
import { useRoomFilesPanel } from './useRoomFilesPanel';

afterEach(cleanup);

it('only opens in the matching room of the mounted host', () => {
  const { result, rerender, unmount } = renderHook(({ roomId }) => useRoomFilesPanel(roomId), {
    initialProps: { roomId: ROOM_ID },
  });
  act(result.current.show);
  expect(result.current.open).toBe(true);
  rerender({ roomId: '!other:example.test' });
  expect(result.current.open).toBe(false);
  rerender({ roomId: ROOM_ID });
  expect(result.current.open).toBe(true);
  unmount();

  // A new account gets a new Room host, even when it enters the same room in the same store.
  const next = renderHook(() => useRoomFilesPanel(ROOM_ID));
  expect(next.result.current.open).toBe(false);
});
