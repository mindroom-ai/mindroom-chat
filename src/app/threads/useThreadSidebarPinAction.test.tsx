// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import type { ThreadStatusSnapshot } from '../event-store/threads/types';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { allRoomsAtom } from '../matrix/state/roomList';
import { makeSpaceThreadEntry } from './all/allThreads.test.shared';
import {
  crossRoomThreadIndexAtom,
  emptyCrossRoomThreadIndexSnapshot,
} from './cross-room/crossRoomThreadIndex';
import { makeThreadSidebarPreferencesAtom } from './cross-room/threadSidebarPreferences';
import { useThreadSidebarPinAction } from './useThreadSidebarPinAction';

const runtime = vi.hoisted(() => ({ triggerTarget: '', watching: vi.fn() }));
vi.mock('../triggers/useClientTriggers', () => ({
  useAllRoomTriggers: (enabled: boolean, roomIds: readonly string[]) => {
    runtime.watching(enabled, roomIds);
    if (!enabled || !runtime.triggerTarget) return new Map();
    const [roomId] = roomIds;
    return new Map([
      [
        roomId,
        [
          {
            enabled: true,
            targetRoomId: roomId,
            targetThreadId: runtime.triggerTarget,
            relation: 'target',
            threadMode: 'thread',
            expiresAt: null,
          },
        ],
      ],
    ]);
  },
}));

afterEach(() => {
  cleanup();
  runtime.watching.mockClear();
  localStorage.clear();
});

it.each<{
  label: string;
  indexed?: boolean;
  triggerTarget?: string;
  waiting?: boolean;
  status?: Partial<ThreadStatusSnapshot>;
  isResolved?: boolean;
  snoozedUntilTs?: number;
  ignored?: boolean;
  pinned?: boolean;
  ignoresSender?: boolean;
  expected: string;
}>([
  { label: 'a standalone post', indexed: false, expected: 'none' },
  { label: 'a newly resolved thread', isResolved: true, expected: 'none' },
  { label: 'a newly reopened thread', status: { isResolved: true }, expected: 'pin' },
  { label: 'a resolved thread with an old pin', isResolved: true, pinned: true, expected: 'unpin' },
  { label: 'a thread from an ignored sender', ignoresSender: true, expected: 'none' },
  {
    label: 'an old pin from an ignored sender',
    ignoresSender: true,
    pinned: true,
    expected: 'unpin',
  },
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
  { label: 'a resting trigger thread', triggerTarget: '$root', expected: 'none' },
  {
    label: 'an indexed trigger when background data is missing',
    status: { activeTriggerCount: 1 },
    expected: 'none',
  },
  {
    label: 'an indexed trigger absent from the current room data',
    status: { activeTriggerCount: 1 },
    triggerTarget: '$other-thread',
    expected: 'pin',
  },
  {
    label: 'an unread trigger thread',
    triggerTarget: '$root',
    status: { isUnread: true },
    expected: 'pin',
  },
  {
    label: 'a resting trigger thread with an old pin',
    triggerTarget: '$root',
    pinned: true,
    expected: 'unpin',
  },
  {
    label: 'a thread waiting on a question after optimistic reopen',
    status: { isResolved: true },
    triggerTarget: '$root',
    waiting: true,
    expected: 'pin',
  },
  { label: 'a quiet thread', expected: 'pin' },
  { label: 'an old pin without an index entry', indexed: false, pinned: true, expected: 'unpin' },
])(
  'offers $expected for $label in a visible ordinary room',
  ({
    indexed = true,
    triggerTarget = '',
    waiting = false,
    status,
    isResolved = false,
    snoozedUntilTs,
    ignored = false,
    pinned,
    ignoresSender,
    expected,
  }) => {
    runtime.triggerTarget = triggerTarget;
    const userId = '@me:example.org';
    const mx = createClient({ baseUrl: 'https://example.org', userId });
    const room = new Room('!work:example.org', mx, userId);
    const entry = makeSpaceThreadEntry({
      roomId: room.roomId,
      threadRootId: '$root',
      replyCount: 0,
    });
    if (waiting) {
      vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
      const message = {
        room_id: room.roomId,
        type: 'm.room.message',
        origin_server_ts: Date.now(),
      };
      const root = new MatrixEvent({
        ...message,
        event_id: entry.threadRootId,
        sender: userId,
        content: { msgtype: 'm.text', body: 'Plan' },
      });
      const question = new MatrixEvent({
        ...message,
        event_id: '$question',
        sender: '@mindroom_helper:example.org',
        content: {
          msgtype: 'm.text',
          body: 'Continue?',
          'm.relates_to': { rel_type: 'm.thread', event_id: entry.threadRootId },
          'io.mindroom.interactive': {
            creator_agent: 'helper',
            question_text: 'Continue?',
            options: { yes: 'Continue' },
            source_event_id: entry.threadRootId,
          },
        },
      });
      room.createThread(entry.threadRootId, root, [question], false);
    }
    if (ignoresSender) {
      mx.store.storeAccountDataEvents([
        new MatrixEvent({
          type: 'm.ignored_user_list',
          content: { ignored_users: { [entry.rootSenderId!]: {} } },
        }),
      ]);
    }
    const store = createStore();
    const index = emptyCrossRoomThreadIndexSnapshot();
    if (indexed)
      index.entries.set(entry.key, {
        ...entry,
        threadRecord: {
          ...entry.threadRecord,
          status: { ...entry.threadRecord.status, ...status },
        },
      });
    store.set(crossRoomThreadIndexAtom, index);
    store.set(allRoomsAtom, { type: 'INITIALIZE', rooms: [room.roomId] });
    if (pinned)
      store.set(makeThreadSidebarPreferencesAtom(userId), {
        type: 'TOGGLE_PIN',
        threadKey: entry.key,
      });
    const { result } = renderHook(
      () =>
        useThreadSidebarPinAction(room, entry.threadRootId, {
          isResolved,
          snoozedUntilTs,
          ignored,
        }),
      {
        wrapper: ({ children }) => (
          <MatrixClientProvider value={mx}>
            <Provider store={store}>{children}</Provider>
          </MatrixClientProvider>
        ),
      }
    );
    const eligible = indexed && !pinned && !isResolved && !ignored && !ignoresSender;
    expect(runtime.watching).toHaveBeenLastCalledWith(eligible, eligible ? [room.roomId] : []);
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
