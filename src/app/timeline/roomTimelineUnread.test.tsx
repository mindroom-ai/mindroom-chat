// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, NotificationCountType, Room } from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { expect, it } from 'vitest';
import { roomToUnreadAtom } from '../matrix/state/roomToUnread';
import { ignoredThreadsAccountAtom } from '../preferences/roamingIgnoredThreads';
import { offersJumpToUnread, useRoomTimelineUnread } from './roomTimelineUnread';

it('offers Jump to Unread and Mark as Read in Classic until the ignored thread is read', () => {
  const userId = '@reader:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room('!room:example.org', mx, userId);
  room.updateMyMembership('join');
  const rootId = '$ignored';
  room.setThreadUnreadNotificationCount(rootId, NotificationCountType.Total, 1);
  const store = createStore();
  store.set(ignoredThreadsAccountAtom, {
    userId,
    rooms: { [room.roomId]: { [rootId]: { ignored_at: 2, watermark_ts: 1 } } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const unreadInfo = { readUptoEventId: '$read', inLiveTimeline: true, scrollTo: false };
  const { result, rerender } = renderHook(
    ({ classic }) => {
      const roomUnread = useRoomTimelineUnread(mx, room, unreadInfo, classic);
      return offersJumpToUnread({ unreadInfo, roomUnread, unreadMarkerShown: false });
    },
    { wrapper, initialProps: { classic: false } }
  );

  expect(result.current).toBe(false);
  rerender({ classic: true });
  expect(result.current).toBe(true);

  act(() => room.setThreadUnreadNotificationCount(rootId, NotificationCountType.Total, 0));
  expect(result.current).toBe(false);
  expect(store.get(roomToUnreadAtom).has(room.roomId)).toBe(false);
});
