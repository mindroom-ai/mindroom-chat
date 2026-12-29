// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it } from 'vitest';
import type { ThreadStatusSnapshot } from '../../event-store/threads/types';
import { allRoomsAtom } from '../../matrix/state/roomList';
import { makeSpaceThreadEntry } from '../all/allThreads.test.shared';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from '../cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from '../cross-room/threadSidebarPreferences';
import { useThreadSidebarPinAction } from '../useThreadSidebarPinAction';

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it.each<{
  label: string;
  indexed?: boolean;
  status?: Partial<ThreadStatusSnapshot>;
  isResolved?: boolean;
  snoozedUntilTs?: number;
  ignored?: boolean;
  pinned?: boolean;
  expected: string;
}>([
  { label: 'a standalone post', indexed: false, expected: 'none' },
  { label: 'a newly resolved thread', isResolved: true, expected: 'none' },
  { label: 'a newly reopened thread', status: { isResolved: true }, expected: 'pin' },
  { label: 'a resolved thread with an old pin', isResolved: true, pinned: true, expected: 'unpin' },
  { label: 'an ignored thread', ignored: true, expected: 'none' },
  { label: 'an ignored thread with an old pin', ignored: true, pinned: true, expected: 'unpin' },
  {
    label: 'a snoozed thread',
    snoozedUntilTs: Number.MAX_SAFE_INTEGER,
    expected: 'none',
  },
  {
    label: 'a newly unsnoozed thread',
    status: { snoozedUntilTs: Number.MAX_SAFE_INTEGER },
    expected: 'pin',
  },
  { label: 'a resting scheduled thread', status: { activeTriggerCount: 1 }, expected: 'none' },
  {
    label: 'a thread waiting for approval',
    status: { activeTriggerCount: 1, hasWaitingSignal: true },
    expected: 'pin',
  },
  { label: 'a quiet thread', expected: 'pin' },
  { label: 'an old pin without an index entry', indexed: false, pinned: true, expected: 'unpin' },
])(
  'offers $expected for $label in a visible ordinary room',
  ({
    indexed = true,
    status,
    isResolved = false,
    snoozedUntilTs,
    ignored = false,
    pinned,
    expected,
  }) => {
    const userId = '@me:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    const room = new Room('!work:example.org', mx, userId);
    const entry = makeSpaceThreadEntry({
      roomId: room.roomId,
      threadRootId: '$root',
      replyCount: 0,
    });
    const store = createStore();
    const index = emptyCrossRoomThreadIndexSnapshot();
    if (indexed) index.entries.set(entry.key, entry);
    store.set(crossRoomThreadIndexAtom, index);
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    if (pinned)
      store.set(makeThreadSidebarPreferencesAtom(userId), {
        type: 'TOGGLE_PIN',
        threadKey: entry.key,
      });
    const { result } = renderHook(
      () =>
        useThreadSidebarPinAction(
          room,
          entry.threadRootId,
          { ...entry.threadRecord.status, ...status },
          {
            isResolved,
            snoozedUntilTs,
            ignored,
          }
        ),
      { wrapper: ({ children }) => <Provider store={store}>{children}</Provider> }
    );
    const action = result.current;
    expect(action ? (action.pinned ? 'unpin' : 'pin') : 'none').toBe(expected);
    if (action) {
      act(() => action.onToggle());
      expect(store.get(makeThreadSidebarPreferencesAtom(userId)).pinnedThreadKeys).toEqual(
        action.pinned ? [] : [entry.key]
      );
    }
  }
);
