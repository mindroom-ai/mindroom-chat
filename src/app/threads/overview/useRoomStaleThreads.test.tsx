// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, NotificationCountType, Room } from 'matrix-js-sdk';
import type { PropsWithChildren } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { DAY_MS } from '../../event-store/threads/threadTimeFilter';
import type { ThreadRecord } from '../../event-store/threads/types';
import { roomEntriesAtom } from '../cross-room/roomThreadEntries';
import { useRoomStaleThreads } from './useRoomStaleThreads';

const now = Date.UTC(2026, 10, 29, 12);
const roomId = '!workshop:example.org';
const userId = '@reader:example.org';

function record(threadRootId: string, age: number): ThreadRecord {
  return {
    roomId,
    threadRootId,
    absoluteIndex: 0,
    presentation: {
      rootPreviewText: threadRootId,
      summaryInfo: undefined,
      summaryText: undefined,
      primarySummaryText: undefined,
      recentThreadSummaryText: undefined,
      latestReplyPreviewText: undefined,
      lastSenderId: undefined,
      lastSenderDisplayName: undefined,
      messageCount: 2,
      participantIds: [userId],
      replyParticipantIds: [],
    },
    status: {
      isKnownThreadRoot: true,
      replyCount: 1,
      isResolved: false,
      isUnread: false,
      isStreaming: false,
      scheduledTaskCount: 0,
      tags: [],
      lastActivityTs: now - age * DAY_MS,
    },
    cache: { eventCount: 0, relationSnapshotComplete: false, tailLoaded: false },
  };
}

function setup(...rows: ThreadRecord[]) {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  const room = new Room(roomId, mx, userId);
  const store = createStore();
  const records = new Map(rows.map((row) => [row.threadRootId, row]));
  expect(store.get(roomEntriesAtom(roomId)).size).toBe(0);
  return {
    room,
    useHook: () =>
      renderHook(
        function useStale({ index }) {
          return useRoomStaleThreads({ room, records: index, enabled: true, snoozeNow: now });
        },
        {
          initialProps: { index: records },
          wrapper: ({ children }: PropsWithChildren) => (
            <Provider store={store}>{children}</Provider>
          ),
        }
      ),
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('protects a Matrix-highlighted thread missing from the cross-room index', () => {
  const { room, useHook } = setup(record('$missed-index', 42), record('$read', 45));
  room.setThreadUnreadNotificationCount('$missed-index', NotificationCountType.Highlight, 1);
  const { result } = useHook();
  expect(result.current.eligibleIds).toEqual(new Set(['$read']));
  expect(result.current.classifyForDays(30).skipped).toMatchObject([
    { record: { threadRootId: '$missed-index' }, reason: 'unread' },
  ]);
});

it('keeps a filtered review within its advertised scope at every cutoff', () => {
  const rows = [record('$visible', 44), record('$hidden', 50), record('$also-hidden', 18)];
  const { useHook } = setup(...rows);
  const { result, rerender } = useHook();
  const roomWide = result.current.eligibleIds;
  expect(roomWide).toEqual(new Set(['$visible', '$hidden']));
  const scope = new Set(['$visible']);
  expect(result.current.classifyForDays(30, scope).eligibleIds).toEqual(scope);
  expect(result.current.classifyForDays(14, scope).eligibleIds).toEqual(scope);
  expect(result.current.classifyForDays(60, scope).eligibleIds.size).toBe(0);
  expect(result.current.classifyForDays(14).eligibleIds.size).toBe(3);

  rerender({ index: new Map(rows.map((row) => [row.threadRootId, { ...row }])) });
  expect(result.current.eligibleIds).toBe(roomWide);
});
