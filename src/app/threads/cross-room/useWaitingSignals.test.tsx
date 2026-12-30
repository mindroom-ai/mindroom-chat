// @vitest-environment jsdom
import { act, cleanup, render, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { Activity, type ReactNode } from 'react';
import { createClient, MatrixEvent, RelationType, Room, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, expect, it, vi } from 'vitest';
import { MINDROOM_THREAD_TAGS_EVENT } from '../../event-store/threads/threadTags';
import { closeClient } from '../../matrix/client/closeClient';
import { buildCrossRoomThreadIndexEntry, crossRoomThreadIndexAtom } from './crossRoomThreadIndex';
import { useRoomSignalsVersion, useWaitingThreadIds } from './useWaitingSignals';

const { listeners } = vi.hoisted(() => ({ listeners: new Map<string, () => void>() }));
vi.mock(import('./threadSignalsReader'), async (importOriginal) => ({
  getThreadSignalsReader: (await importOriginal()).getThreadSignalsReader,
  subscribeRoomSignals: (_mx: MatrixClient, roomId: string, notify: () => void) => {
    listeners.set(roomId, notify);
    return () => listeners.delete(roomId);
  },
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it('finds a waiting question in a resting Later thread before the index lists it', () => {
  const roomId = '!plan:example.org';
  const userId = '@me:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, userId);
  const rootId = '$plan';
  const now = Date.now();
  const root = new MatrixEvent({
    event_id: rootId,
    room_id: roomId,
    sender: userId,
    origin_server_ts: now - 1_000,
    type: 'm.room.message',
    content: { msgtype: 'm.text', body: 'Plan the garden' },
  });
  const question = new MatrixEvent({
    event_id: '$question',
    room_id: roomId,
    sender: '@mindroom_garden:example.org',
    origin_server_ts: now,
    type: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: 'Which herb should we plant?',
      'm.relates_to': { rel_type: RelationType.Thread, event_id: rootId },
      'io.mindroom.interactive': {
        creator_agent: 'garden',
        question_text: 'Which herb should we plant?',
        options: { '🌿': 'basil' },
        source_event_id: rootId,
      },
    },
  });
  room.createThread(rootId, root, [question], false);
  const store = createStore();
  const candidates = [rootId, '$missing'];
  const { result, unmount } = renderHook(() => useWaitingThreadIds(room, mx, userId, candidates), {
    wrapper: ({ children }: { children: ReactNode }) => (
      <Provider store={store}>{children}</Provider>
    ),
  });
  try {
    expect(store.get(crossRoomThreadIndexAtom).entries.size).toBe(0);
    expect(result.current).toEqual(new Set([rootId]));
  } finally {
    unmount();
    closeClient(mx);
  }
});

it('uses the same resolution boundary before and after the index lists a thread', () => {
  const roomId = '!ferns:example.org';
  const userId = '@me:example.org';
  const agentId = '@mindroom_garden:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
  const room = new Room(roomId, mx, userId);
  const resolvedTs = Date.now() - 1_000;
  const entries = ['$before', '$at', '$after', '$question'].map((id, i) => {
    const question = id === '$question';
    const root = new MatrixEvent({
      event_id: id,
      room_id: roomId,
      sender: userId,
      origin_server_ts: resolvedTs - 1_000,
      type: 'm.room.message',
      content: { msgtype: 'm.text', body: 'Plan the greenhouse' },
    });
    const reply = new MatrixEvent({
      event_id: `${id}-reply`,
      room_id: roomId,
      sender: agentId,
      origin_server_ts: resolvedTs + i - 1,
      type: question ? 'm.room.message' : 'io.mindroom.tool_approval',
      content: {
        'm.relates_to': { rel_type: RelationType.Thread, event_id: id },
        ...(question
          ? {
              msgtype: 'm.text',
              body: 'Which herb?',
              'io.mindroom.interactive': {
                creator_agent: 'garden',
                question_text: 'Which herb?',
                options: { '🌿': 'basil' },
                source_event_id: id,
              },
            }
          : {
              tool_name: 'water_ferns',
              arguments: {},
              agent_name: 'garden',
              requester_id: userId,
              approvable: true,
              status: 'pending',
              approval_id: id,
              requested_at: new Date(resolvedTs + i - 1).toISOString(),
              expires_at: new Date(resolvedTs + 60_000).toISOString(),
              thread_id: id,
            }),
      },
    });
    room.createThread(id, root, [reply], false);
    room.currentState.setStateEvents([
      new MatrixEvent({
        event_id: `${id}-resolved`,
        room_id: roomId,
        sender: userId,
        origin_server_ts: resolvedTs,
        type: MINDROOM_THREAD_TAGS_EVENT,
        state_key: JSON.stringify([id, 'resolved']),
        content: { set_by: userId, set_at: new Date(resolvedTs).toISOString() },
      }),
    ]);
    const entry = buildCrossRoomThreadIndexEntry({ room, threadRootId: id, currentUserId: userId });
    if (!entry) throw new Error(`No index entry for ${id}`);
    expect(entry.resolvedTs).toBe(resolvedTs);
    return entry;
  });
  const store = createStore();
  const candidates = entries.map((entry) => entry.threadRootId);
  const records = new Map(entries.map((entry) => [entry.threadRootId, entry.threadRecord]));
  const { result, unmount } = renderHook(
    () => useWaitingThreadIds(room, mx, userId, candidates, (id) => records.get(id)),
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <Provider store={store}>{children}</Provider>
      ),
    }
  );
  try {
    const beforeIndex = result.current;
    act(() =>
      store.set(crossRoomThreadIndexAtom, (snapshot) => ({
        ...snapshot,
        entries: new Map(entries.map((entry) => [entry.key, entry])),
      }))
    );
    expect(result.current).toEqual(new Set(['$after']));
    expect(beforeIndex).toEqual(result.current);
  } finally {
    unmount();
    closeClient(mx);
  }
});

it('invalidates the waiting filter on signal-only changes and detaches when inactive', () => {
  vi.useFakeTimers();
  const mx = {} as MatrixClient;
  const roomIds = ['!sketch:example.org', '!samples:example.org'];
  const { result, rerender } = renderHook(
    ({ enabled }) => useRoomSignalsVersion(mx, roomIds, { enabled }).version,
    { initialProps: { enabled: false } }
  );
  expect(listeners.size).toBe(0);
  rerender({ enabled: true });
  expect([...listeners.keys()]).toEqual(roomIds);
  act(() => {
    roomIds.forEach((roomId) => listeners.get(roomId)?.());
    vi.advanceTimersByTime(150);
  });
  expect(result.current).toBe(1);
  act(() => listeners.get(roomIds[0]!)?.());
  rerender({ enabled: false });
  act(() => {
    vi.advanceTimersByTime(150);
  });
  expect(listeners.size).toBe(0);
  expect(result.current).toBe(1);
});

it('invalidates memoized waiting signals on Activity reveal', () => {
  const mx = {} as MatrixClient;
  const roomIds = ['!room:example.org'];
  function Probe({ ids }: { ids: string[] }) {
    return <output>{useRoomSignalsVersion(mx, ids, { enabled: true }).version}</output>;
  }
  const tree = (mode: 'visible' | 'hidden', ids = roomIds) => (
    <Activity mode={mode}>
      <Probe ids={ids} />
    </Activity>
  );
  const view = render(tree('visible'));
  expect(view.container.textContent).toBe('0');
  view.rerender(tree('hidden'));
  expect(listeners.size).toBe(0);
  view.rerender(tree('visible'));
  expect(view.container.textContent).toBe('1');
  expect(listeners.size).toBe(1);
  view.rerender(tree('visible', [...roomIds]));
  expect(view.container.textContent).toBe('1');
});
