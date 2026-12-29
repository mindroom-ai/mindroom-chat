// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import type { ThreadStatusSnapshot } from '../../event-store/threads/types';
import { allRoomsAtom } from '../../matrix/state/roomList';
import type { ThreadActionsMenuProps } from '../ThreadActionsMenu';
import { makeSpaceThreadEntry } from '../all/allThreads.test.shared';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from '../cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from '../cross-room/threadSidebarPreferences';
import { LazyThreadActionsMenu } from '../LazyThreadActionsMenu';

vi.mock('../ThreadActionsMenu', () => ({
  ThreadActionsMenu: ({ sidebarPin }: ThreadActionsMenuProps) => (
    <div data-testid="sidebar-pin">
      {sidebarPin ? (sidebarPin.pinned ? 'unpin' : 'pin') : 'none'}
    </div>
  ),
}));

afterEach(() => {
  cleanup();
  localStorage.clear();
});

it.each<{
  label: string;
  indexed?: boolean;
  ownPower?: boolean;
  status?: Partial<ThreadStatusSnapshot>;
  pinned?: boolean;
  expected: string;
}>([
  { label: 'a standalone post', indexed: false, expected: 'none' },
  { label: 'a resolved thread', status: { isResolved: true }, expected: 'none' },
  {
    label: 'a snoozed thread',
    status: { snoozedUntilTs: Number.MAX_SAFE_INTEGER },
    expected: 'none',
  },
  { label: 'an ignored thread', status: { isIgnored: true }, expected: 'none' },
  { label: 'a resting scheduled thread', status: { activeTriggerCount: 1 }, expected: 'none' },
  {
    label: 'a thread waiting for approval',
    status: { activeTriggerCount: 1, hasWaitingSignal: true },
    expected: 'pin',
  },
  { label: 'a quiet thread', expected: 'pin' },
  { label: 'an indexed Compact row', ownPower: false, expected: 'pin' },
  { label: 'an old pin without an index entry', indexed: false, pinned: true, expected: 'unpin' },
])(
  'offers $expected for $label in a visible ordinary room',
  async ({ indexed = true, ownPower = true, status, pinned, expected }) => {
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
    render(
      <Provider store={store}>
        <LazyThreadActionsMenu
          ownPower={ownPower}
          room={room}
          rootId={entry.threadRootId}
          threadRecord={{
            ...entry.threadRecord,
            status: { ...entry.threadRecord.status, ...status },
          }}
          anchor={{ x: 0, y: 0, width: 0, height: 0 }}
          onClose={vi.fn()}
        />
      </Provider>
    );
    expect((await screen.findByTestId('sidebar-pin')).textContent).toBe(expected);
  }
);
