import React from 'react';
import { createStore, Provider } from 'jotai';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventTimeline, KnownMembership, MatrixClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { useMatrixClient } from '../../matrix/hooks/useMatrixClient';
import { markClientDeactivated } from '../../matrix/client/closeClient';
import { createSessionId } from '../../matrix/session/sessions';
import { forgetAccountState } from '../../shell/accountState';
import { deferred } from '../open/test-utils/deferred';
import {
  clearThreadSummarySharedState,
  storeThreadSummaryInState,
} from '../../event-store/threads/threadSummaryState';
import {
  getEffectiveThreadTags,
  hasPendingThreadTags,
  observePendingThreadTagEcho,
  resetPendingThreadTagsForTests,
  setPendingThreadTag,
  settlePendingThreadTags,
} from './threadTagPending';
import {
  buildPerTagStateKey,
  MINDROOM_THREAD_TAGS_EVENT,
} from '../../event-store/threads/threadTags';
import { getValidThreadRootEvent } from '../../event-store/threads/threadUtils';
import bundledThreadRoot from '../../event-store/threads/fixtures/thread-summary-continued.json';
import {
  BatchUndoError,
  clearThreadResolveUndo,
  threadResolveUndoStackAtom,
} from './threadResolveUndo';
import {
  resolveThreadsBatch,
  setThreadResolved,
  undoThreadResolve,
  useMutateThreadTags,
  writeThreadTag,
} from './useMutateThreadTags';
import { useRoomThreadResolutionMap, type ThreadResolutionState } from './useRoomThreadTags';

vi.mock('../../i18n/i18n', async () => ({
  default: (await import('i18next')).default,
}));

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: vi.fn(),
}));

const { threadUtilsMockState } = vi.hoisted(() => ({
  threadUtilsMockState: {
    defaultGetValidThreadRootEvent: undefined as
      typeof import('../../event-store/threads/threadUtils').getValidThreadRootEvent | undefined,
  },
}));

vi.mock('../../event-store/threads/threadUtils', async () => {
  const actual = await vi.importActual<typeof import('../../event-store/threads/threadUtils')>(
    '../../event-store/threads/threadUtils'
  );
  threadUtilsMockState.defaultGetValidThreadRootEvent = actual.getValidThreadRootEvent;
  return {
    ...actual,
    getValidThreadRootEvent: vi.fn(actual.getValidThreadRootEvent),
  };
});

const mockedUseMatrixClient = vi.mocked(useMatrixClient);
const mockedGetValidThreadRootEvent = vi.mocked(getValidThreadRootEvent);
const ISO_1 = '2026-04-07T00:00:01.000Z';
const ISO_2 = '2026-04-07T00:00:02.000Z';

type HarnessProps = {
  room: Room;
  onRender: (value: ReturnType<typeof useMutateThreadTags>) => void;
};

function Harness({ room, onRender }: HarnessProps) {
  onRender(useMutateThreadTags(room));
  return null;
}

const makeThreadRootEvent = (eventId: string) => {
  const event = new MatrixEvent({
    content: { body: 'Root', msgtype: 'm.text' },
    event_id: eventId,
    origin_server_ts: 1,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    type: 'm.room.message',
  });
  Object.defineProperty(event, 'isThreadRoot', {
    value: true,
    configurable: true,
  });
  return event;
};

const makeStandaloneMessageEvent = (eventId: string, body = 'Standalone message') =>
  new MatrixEvent({
    content: { body, msgtype: 'm.text' },
    event_id: eventId,
    origin_server_ts: 1,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    type: 'm.room.message',
  });

const makeLegacyThreadTagsEvent = (
  stateKey: string,
  tags: Record<string, Record<string, unknown>>
) =>
  new MatrixEvent({
    content: { tags },
    event_id: `$legacy-thread-tags-${stateKey}`,
    origin_server_ts: 1,
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    state_key: stateKey,
    type: MINDROOM_THREAD_TAGS_EVENT,
  });

const makePerTagEvent = (
  threadRootId: string,
  tagName: string,
  content: Record<string, unknown>,
  sender = '@alice:example.org'
) =>
  new MatrixEvent({
    content,
    event_id: `$per-tag-${threadRootId}-${tagName}`,
    origin_server_ts: 1,
    room_id: '!room:example.org',
    sender,
    state_key: buildPerTagStateKey(threadRootId, tagName),
    type: MINDROOM_THREAD_TAGS_EVENT,
  });

const makeRoom = (
  events: MatrixEvent[] = [],
  eventsById: Record<string, MatrixEvent> = {},
  roomId = '!room:example.org'
) =>
  ({
    roomId,
    getThread: (threadId: string) =>
      threadId === '$root' ? ({ rootEvent: makeThreadRootEvent('$root') } as never) : undefined,
    findEventById: (eventId: string) => eventsById[eventId],
    getUnfilteredTimelineSet: () => ({
      relations: { getChildEventsForEvent: () => undefined },
      getTimelineForEvent: () => null,
    }),
    getLiveTimeline: () => ({
      getState: () => ({
        getStateEvents: (eventType: string, stateKey?: string) => {
          const matching = eventType === MINDROOM_THREAD_TAGS_EVENT ? [...events] : [];
          return stateKey === undefined
            ? matching
            : matching.find((e) => e.getStateKey() === stateKey);
        },
      }),
    }),
  }) as unknown as Room;

const pendingTags = (room: Room, threadRootId: string) =>
  hasPendingThreadTags(room, threadRootId) ? getEffectiveThreadTags(room, threadRootId) : undefined;

describe('useMutateThreadTags', () => {
  const sendStateEvent = vi.fn();
  const acknowledgeWrite = async () => ({ event_id: `$write-${sendStateEvent.mock.calls.length}` });
  const makeClient = (...rooms: Room[]) =>
    ({
      getSafeUserId: () => '@alice:example.org',
      getHomeserverUrl: () => 'https://example.org',
      sendStateEvent,
      getRoom: (roomId: string) => rooms.find((room) => room.roomId === roomId),
    }) as unknown as MatrixClient;

  beforeEach(() => {
    sendStateEvent.mockReset();
    sendStateEvent.mockImplementation(acknowledgeWrite);
    mockedGetValidThreadRootEvent.mockReset();
    mockedGetValidThreadRootEvent.mockImplementation(
      threadUtilsMockState.defaultGetValidThreadRootEvent!
    );
    mockedUseMatrixClient.mockReturnValue(makeClient());
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
    vi.useRealTimers();
    resetPendingThreadTagsForTests();
    clearThreadSummarySharedState();
  });

  describe('resolve Undo', () => {
    it('names an unopened thread by its bundled title instead of its root body', async () => {
      const { room_id: roomId, event_id: rootId, sender: userId } = bundledThreadRoot;
      const mx = new MatrixClient({ baseUrl: 'https://example.org', userId });
      vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$resolved' });
      const room = new Room(roomId, mx, userId, { timelineSupport: true });
      room.getUnfilteredTimelineSet().addLiveEvent(new MatrixEvent(bundledThreadRoot), {
        addToState: false,
      });
      const store = createStore();

      await setThreadResolved(mx, room, rootId, true, store);

      expect(store.get(threadResolveUndoStackAtom).at(-1)?.title).toBe(
        'Release checklist and launch dates'
      );
      expect(room.getThread(rootId)).toBeNull();
    });

    it('names an unopened thread from the session summary when the root has no bundled title', async () => {
      const rootId = '$unopened';
      const room = makeRoom([], { [rootId]: makeStandaloneMessageEvent(rootId) });
      const mx = makeClient(room);
      const store = createStore();
      const sessionId = createSessionId(mx.getHomeserverUrl(), mx.getSafeUserId());
      storeThreadSummaryInState(sessionId, room.roomId, rootId, {
        summaryText: 'Launch checklist',
      });

      await setThreadResolved(mx, room, rootId, true, store);

      expect(store.get(threadResolveUndoStackAtom).at(-1)?.title).toBe('Launch checklist');
    });

    it('replaces a member Matrix ID in the root title before truncating it', async () => {
      const rootId = '$unopened';
      const memberId = `@${'b'.repeat(110)}:example.org`;
      const root = makeStandaloneMessageEvent(rootId, `Ask ${memberId} about the release`);
      const userId = '@alice:example.org';
      const roomId = '!room:example.org';
      const mx = new MatrixClient({ baseUrl: 'https://example.org', userId });
      vi.spyOn(mx, 'sendStateEvent').mockResolvedValue({ event_id: '$resolved' });
      const room = new Room(roomId, mx, userId, { timelineSupport: true });
      room.currentState.setStateEvents([
        new MatrixEvent({
          type: 'm.room.member',
          room_id: roomId,
          sender: memberId,
          state_key: memberId,
          content: { membership: KnownMembership.Join, displayname: 'Bob' },
        }),
      ]);
      room.getUnfilteredTimelineSet().addLiveEvent(root, { addToState: false });
      const store = createStore();

      await setThreadResolved(mx, room, rootId, true, store);

      expect(store.get(threadResolveUndoStackAtom).at(-1)?.title).toBe('Ask Bob about the release');
    });

    const pop = (mx: MatrixClient, store: ReturnType<typeof createStore>) => {
      const stack = store.get(threadResolveUndoStackAtom);
      const entry = stack.at(-1)!;
      store.set(threadResolveUndoStackAtom, stack.slice(0, -1));
      return undoThreadResolve(mx, entry);
    };

    const draftReopen = makePerTagEvent('$root', 'resolved', {
      'com.mindroom.turn_restrictions': { denied: [], no_tools: true },
    });
    const draftReopenFor = (threadRootId: string, eventId: string) =>
      new MatrixEvent({
        ...draftReopen.event,
        event_id: eventId,
        state_key: buildPerTagStateKey(threadRootId, 'resolved'),
      });

    it('prunes Undo on a redundant reopen without rewriting the synced tombstone', async () => {
      const room = makeRoom([draftReopen]);
      const store = createStore();
      store.set(threadResolveUndoStackAtom, [{ roomId: room.roomId, threadRootId: '$root' }]);

      await setThreadResolved(makeClient(room), room, '$root', false, store);

      expect(sendStateEvent).not.toHaveBeenCalled();
      expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
    });

    it('restores a snooze on Undo without rewriting the synced tombstone', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(ISO_1));
      const snooze = { set_by: '@alice:example.org', set_at: ISO_1, data: { until: ISO_2 } };
      const room = makeRoom([draftReopen]);
      const store = createStore();
      store.set(threadResolveUndoStackAtom, [
        {
          roomId: room.roomId,
          threadRootId: '$root',
          snooze: { metadata: snooze, clearing: Promise.resolve() },
        },
      ]);

      await pop(makeClient(room), store);

      expect(sendStateEvent).toHaveBeenCalledExactlyOnceWith(
        room.roomId,
        MINDROOM_THREAD_TAGS_EVENT,
        snooze,
        '["$root","snoozed"]'
      );
      expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
    });

    it.each(['before ACK', 'after ACK', 'superseded after ACK'])(
      'keeps Undo snooze optimistic until the exact receipt and state echo arrive (%s)',
      async (delivery) => {
        const userId = '@alice:example.org';
        const sdk = new MatrixClient({ baseUrl: 'https://example.org', userId });
        const room = new Room('!room:example.org', sdk, userId, { timelineSupport: true });
        await room.addLiveEvents([makeStandaloneMessageEvent('$root')], { addToState: false });
        const snooze = { set_by: userId, set_at: ISO_1, data: { until: '2099-01-01T00:00:00Z' } };
        const update = (id: string, content: Record<string, unknown>, replacesState?: string) =>
          room.currentState.setStateEvents([
            new MatrixEvent({
              type: MINDROOM_THREAD_TAGS_EVENT,
              state_key: buildPerTagStateKey('$root', 'snoozed'),
              room_id: room.roomId,
              event_id: id,
              sender: userId,
              content,
              unsigned: replacesState ? { replaces_state: replacesState } : undefined,
            }),
          ]);
        update('$previous-snooze', snooze);
        const store = createStore();
        const mx = makeClient(room);
        let row: ThreadResolutionState | undefined;
        function RoomView() {
          row = useRoomThreadResolutionMap(room).get('$root');
          return null;
        }
        let renderer!: ReturnType<typeof create>;
        act(() => {
          renderer = create(React.createElement(RoomView));
        });
        try {
          const pending = () => hasPendingThreadTags(room, '$root', 'snoozed');
          const status = () => ({ pending: pending(), setAt: row?.tags?.snoozed?.set_at });
          const optimistic = { pending: true, setAt: snooze.set_at };
          await act(async () => setThreadResolved(mx, room, '$root', true, store));
          expect(store.get(threadResolveUndoStackAtom).at(-1)?.snooze?.metadata).toEqual(snooze);
          expect(row?.tags?.snoozed).toBeUndefined();

          if (delivery === 'superseded after ACK') act(() => update('$write-2', {}));
          const put = deferred<{ event_id: string }>();
          sendStateEvent
            .mockResolvedValueOnce({ event_id: '$reopened' })
            .mockReturnValueOnce(put.promise);
          let undo!: Promise<void>;
          await act(async () => {
            undo = pop(mx, store);
            await vi.waitFor(() => expect(sendStateEvent).toHaveBeenCalledTimes(4));
          });
          expect(sendStateEvent).toHaveBeenLastCalledWith(
            room.roomId,
            MINDROOM_THREAD_TAGS_EVENT,
            snooze,
            buildPerTagStateKey('$root', 'snoozed')
          );
          // Resolve's earlier empty sync arrives after Undo has started a byte-identical restore.
          const whileOld = status();
          if (delivery !== 'superseded after ACK') act(() => update('$write-2', {}));
          const afterClear = status();

          if (delivery === 'before ACK') act(() => update('$restored-snooze', snooze));
          await act(async () => {
            put.resolve({ event_id: '$restored-snooze' });
            await undo;
          });
          const afterAck = status();
          if (delivery === 'after ACK') {
            act(() => update('$older-same-content', snooze));
            expect.soft(status()).toEqual(optimistic);
            act(() => update('$restored-snooze', snooze));
          }
          if (delivery === 'superseded after ACK')
            act(() => update('$later-unsnooze', {}, '$restored-snooze'));

          expect.soft(whileOld).toEqual(optimistic);
          expect.soft(afterClear).toEqual(optimistic);
          expect
            .soft(afterAck)
            .toEqual(
              delivery === 'before ACK' ? { pending: false, setAt: snooze.set_at } : optimistic
            );
          expect(status()).toEqual({
            pending: false,
            setAt: delivery === 'superseded after ACK' ? undefined : snooze.set_at,
          });
        } finally {
          act(() => renderer.unmount());
        }
      }
    );

    it.each(['before acknowledgment', 'after acknowledgment', 'without an index observer'])(
      'Undo preserves a same-sync draft reopen delivered %s',
      async (delivery) => {
        const userId = '@alice:example.org';
        const sdk = new MatrixClient({ baseUrl: 'https://example.org', userId });
        const room = new Room('!room:example.org', sdk, userId, { timelineSupport: true });
        await room.addLiveEvents([makeStandaloneMessageEvent('$root')], { addToState: false });
        const mx = makeClient(room);
        const store = createStore();
        const put = deferred<{ event_id: string }>();
        sendStateEvent.mockReturnValueOnce(put.promise);
        const resolving = setThreadResolved(mx, room, '$root', true, store);
        const resolveEcho = new MatrixEvent({
          ...draftReopen.event,
          event_id: '$resolve',
          content: getEffectiveThreadTags(room, '$root').tags.resolved,
        });
        const finishWrite = () => {
          put.resolve({ event_id: '$resolve' });
          return resolving;
        };
        if (delivery !== 'before acknowledgment') await finishWrite();

        // state_after installs the tombstone; the earlier Resolve only appears in the timeline.
        room.currentState.setStateEvents([new MatrixEvent({ ...draftReopen.event })]);
        await room.addLiveEvents([resolveEcho], { addToState: false });
        if (delivery !== 'without an index observer')
          observePendingThreadTagEcho(room, resolveEcho, true);
        if (delivery === 'before acknowledgment') {
          expect(hasPendingThreadTags(room, '$root', 'resolved')).toBe(true);
          await finishWrite();
        }
        expect(hasPendingThreadTags(room, '$root', 'resolved')).toBe(
          delivery === 'without an index observer'
        );

        await pop(mx, store);

        expect(sendStateEvent).toHaveBeenCalledOnce();
        expect(hasPendingThreadTags(room, '$root', 'resolved')).toBe(false);
      }
    );

    it('Undo writes an empty removal for an unconfirmed Resolve over a draft reopen', async () => {
      const room = makeRoom([draftReopen]);
      const store = createStore();
      const mx = makeClient(room);
      await setThreadResolved(mx, room, '$root', true, store);

      await pop(mx, store);

      expect(sendStateEvent).toHaveBeenCalledTimes(2);
      expect(sendStateEvent).toHaveBeenLastCalledWith(
        room.roomId,
        MINDROOM_THREAD_TAGS_EVENT,
        {},
        '["$root","resolved"]'
      );
    });

    it.each(['slow PUT', 'stalled sync', 'a later draft reopen'])(
      'Undo distinguishes old and new tombstones after the optimistic Resolve expires with %s',
      async (scenario) => {
        vi.useFakeTimers();
        const events = [draftReopenFor('$root', '$tomb-old')];
        const room = makeRoom(events);
        const store = createStore();
        const mx = makeClient(room);
        const put = deferred<{ event_id: string }>();
        sendStateEvent.mockReturnValueOnce(put.promise);
        const resolving = setThreadResolved(mx, room, '$root', true, store);
        const finish = () => {
          put.resolve({ event_id: '$resolve' });
          return resolving;
        };

        if (scenario !== 'slow PUT') await finish();
        await vi.advanceTimersByTimeAsync(15_000);
        expect(hasPendingThreadTags(room, '$root', 'resolved')).toBe(false);
        if (scenario === 'slow PUT') await finish();
        expect(store.get(threadResolveUndoStackAtom).at(-1)?.priorDraftTombstoneId).toBe(
          '$tomb-old'
        );
        if (scenario === 'a later draft reopen') events[0] = draftReopenFor('$root', '$tomb-new');
        sendStateEvent.mockClear();

        await pop(mx, store);

        if (scenario === 'a later draft reopen') {
          expect(sendStateEvent).not.toHaveBeenCalled();
        } else {
          expect(sendStateEvent).toHaveBeenCalledExactlyOnceWith(
            room.roomId,
            MINDROOM_THREAD_TAGS_EVENT,
            {},
            '["$root","resolved"]'
          );
        }
      }
    );

    it('preserves Undo order on duplicate resolves and removes manual reopens', async () => {
      const first = makeRoom();
      const second = makeRoom([], {}, '!other:example.org');
      const mx = makeClient(first, second);
      const store = createStore();
      const roomIds = () => store.get(threadResolveUndoStackAtom).map((entry) => entry.roomId);
      await setThreadResolved(mx, first, '$root', true, store);
      await setThreadResolved(mx, second, '$root', true, store);
      const stack = store.get(threadResolveUndoStackAtom);
      expect(roomIds()).toEqual([first.roomId, second.roomId]);
      await setThreadResolved(mx, first, '$root', true, store);
      expect(store.get(threadResolveUndoStackAtom)).toBe(stack);

      await pop(mx, store);
      expect(sendStateEvent).toHaveBeenLastCalledWith(
        second.roomId,
        MINDROOM_THREAD_TAGS_EVENT,
        {},
        '["$root","resolved"]'
      );
      sendStateEvent.mockRejectedValueOnce(new Error('Resolve failed'));
      await expect(setThreadResolved(mx, second, '$root', true, store)).rejects.toThrow(
        'Resolve failed'
      );
      expect(roomIds()).toEqual([first.roomId]);
      await setThreadResolved(mx, first, '$root', false, store);
      expect(roomIds()).toEqual([]);
    });

    it('does not create Undo for a live resolved tag unless a pending reopen overrides it', async () => {
      const room = makeRoom([
        makePerTagEvent('$root', 'resolved', { set_by: '@alice:example.org', set_at: ISO_1 }),
      ]);
      const mx = makeClient(room);
      const store = createStore();

      await setThreadResolved(mx, room, '$root', true, store);
      expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
      await setThreadResolved(mx, room, '$root', false, store);
      await setThreadResolved(mx, room, '$root', true, store);
      expect(store.get(threadResolveUndoStackAtom)).toHaveLength(1);
    });

    it.each([
      ['restores your active snooze unchanged', true, false],
      ['does not restore an expired snooze', true, true],
      ["does not restore another user's active snooze", false, false],
    ] as const)('%s', async (_description, own, expired) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(ISO_1));
      const snooze = {
        set_by: own ? '@alice:example.org' : '@bob:example.org',
        set_at: ISO_1,
        note: 'Check back later',
        data: { until: ISO_2, extra: { label: 'lunch' } },
      };
      const room = own
        ? makeRoom()
        : makeRoom([makePerTagEvent('$root', 'snoozed', snooze, snooze.set_by)]);
      const store = createStore();
      const mx = makeClient(room);
      if (own) setPendingThreadTag(room, '$root', 'snoozed', snooze);
      await setThreadResolved(mx, room, '$root', true, store);
      expect(store.get(threadResolveUndoStackAtom).at(-1)?.snooze?.metadata).toEqual(
        own ? snooze : undefined
      );
      expect(sendStateEvent).toHaveBeenLastCalledWith(
        room.roomId,
        MINDROOM_THREAD_TAGS_EVENT,
        {},
        '["$root","snoozed"]'
      );

      vi.setSystemTime(Date.parse(snooze.data.until) - (expired ? 0 : 1));
      sendStateEvent.mockClear();
      await pop(mx, store);
      expect(sendStateEvent.mock.calls.map((call) => [call[3], call[2]])).toEqual([
        ['["$root","resolved"]', {}],
        ...(own && !expired ? [['["$root","snoozed"]', snooze]] : []),
      ]);
    });

    it('keeps Undo available if resolve succeeded but clearing its snooze failed', async () => {
      const room = makeRoom([
        makePerTagEvent('$root', 'snoozed', {
          set_by: '@alice:example.org',
          set_at: ISO_1,
          data: { until: '2099-01-01T00:00:00.000Z' },
        }),
      ]);
      const store = createStore();
      const mx = makeClient(room);
      sendStateEvent
        .mockResolvedValueOnce({ event_id: '$resolve' })
        .mockRejectedValueOnce(new Error('Clear failed'));
      await expect(setThreadResolved(mx, room, '$root', true, store)).rejects.toThrow(
        'Clear failed'
      );
      expect(store.get(threadResolveUndoStackAtom)).toHaveLength(1);
      await pop(mx, store);
      expect(pendingTags(room, '$root')?.tags.resolved).toBeUndefined();
    });

    it('ignores late resolves after clearing the stack for an account change', async () => {
      const room = makeRoom([], { $second: makeThreadRootEvent('$second') });
      const store = createStore();
      const mx = makeClient(room);
      await setThreadResolved(mx, room, '$root', true, store);
      let finish!: () => void;
      sendStateEvent.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          })
      );
      const late = setThreadResolved(mx, room, '$second', true, store);
      clearThreadResolveUndo(store);
      expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
      finish();
      await late;
      expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
    });

    const setupBatch = (ids: readonly string[], events: MatrixEvent[] = []) => {
      const roots = Object.fromEntries(ids.map((id) => [id, makeStandaloneMessageEvent(id)]));
      const room = makeRoom(events, roots);
      return { room, mx: makeClient(room), store: createStore() };
    };

    it('checks each thread against its own pre-Resolve tombstone on batch Undo', async () => {
      vi.useFakeTimers();
      const ids = ['$root', '$other'];
      const events = ids.map((id) => draftReopenFor(id, `${id}-old`));
      const { mx, room, store } = setupBatch(ids, events);

      await resolveThreadsBatch(mx, room, ids, store);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(store.get(threadResolveUndoStackAtom).at(-1)?.batch).toMatchObject([
        { threadRootId: '$root', priorDraftTombstoneId: '$root-old' },
        { threadRootId: '$other', priorDraftTombstoneId: '$other-old' },
      ]);
      events[1] = draftReopenFor('$other', '$other-new');
      sendStateEvent.mockClear();

      await pop(mx, store);

      expect(sendStateEvent).toHaveBeenCalledExactlyOnceWith(
        room.roomId,
        MINDROOM_THREAD_TAGS_EVENT,
        {},
        '["$root","resolved"]'
      );
    });

    it('pushes a titled single Undo when only one distinct thread needs resolving', async () => {
      const ids = ['$root', '$root', '$done'];
      const { mx, room, store } = setupBatch(ids, [
        makePerTagEvent('$done', 'resolved', { set_by: '@alice:example.org', set_at: ISO_1 }),
      ]);

      const result = await resolveThreadsBatch(mx, room, ids, store);

      expect(result.resolvedIds).toContain('$root');
      expect(result.failedIds).toEqual([]);
      expect(sendStateEvent).toHaveBeenCalledTimes(1);
      expect(sendStateEvent).toHaveBeenCalledWith(
        room.roomId,
        MINDROOM_THREAD_TAGS_EVENT,
        expect.objectContaining({ set_by: '@alice:example.org' }),
        buildPerTagStateKey('$root', 'resolved')
      );
      expect(store.get(threadResolveUndoStackAtom)).toEqual([
        { roomId: room.roomId, threadRootId: '$root', title: 'Root' },
      ]);
    });

    it('reopens the whole batch in one Undo and restores its active snooze', async () => {
      const ids = ['$root', '$other', '$root'];
      const snooze = {
        set_by: '@alice:example.org',
        set_at: ISO_1,
        data: { until: '2099-01-01T00:00:00.000Z' },
      };
      const { mx, room, store } = setupBatch(ids, [makePerTagEvent('$root', 'snoozed', snooze)]);

      const result = await resolveThreadsBatch(mx, room, ids, store);

      expect(result).toEqual({ resolvedIds: ['$root', '$other'], failedIds: [] });
      expect(store.get(threadResolveUndoStackAtom)).toMatchObject([
        {
          roomId: room.roomId,
          threadRootId: '$root',
          batch: [{ threadRootId: '$root' }, { threadRootId: '$other' }],
        },
      ]);
      expect(pendingTags(room, '$root')?.tags.resolved).toBeDefined();
      expect(pendingTags(room, '$root')?.tags.snoozed).toBeUndefined();
      expect(pendingTags(room, '$other')?.tags.resolved).toBeDefined();

      await pop(mx, store);

      expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
      expect(pendingTags(room, '$root')?.tags).toEqual({ snoozed: snooze });
      expect(pendingTags(room, '$other')?.tags).toEqual({});
    });

    it('reports a failed resolve and undoes only the successful writes', async () => {
      const ids = ['$root', '$failed', '$last'];
      const { mx, room, store } = setupBatch(ids);
      const failedKey = buildPerTagStateKey('$failed', 'resolved');
      sendStateEvent.mockImplementation((_roomId, _type, _content, stateKey: string) =>
        stateKey === failedKey ? Promise.reject(new Error('Resolve failed')) : acknowledgeWrite()
      );

      const result = await resolveThreadsBatch(mx, room, ids, store);

      expect(result).toEqual({ resolvedIds: ['$root', '$last'], failedIds: ['$failed'] });
      expect(pendingTags(room, '$failed')).toBeUndefined();
      sendStateEvent.mockClear();
      await pop(mx, store);
      expect(sendStateEvent).toHaveBeenCalledTimes(2);
      for (const id of result.resolvedIds) {
        expect(sendStateEvent).toHaveBeenCalledWith(
          room.roomId,
          MINDROOM_THREAD_TAGS_EVENT,
          {},
          buildPerTagStateKey(id, 'resolved')
        );
      }
    });

    it('reports a resolve only as successful when clearing its snooze fails', async () => {
      const snooze = {
        set_by: '@alice:example.org',
        set_at: ISO_1,
        data: { until: '2099-01-01T00:00:00.000Z' },
      };
      const ids = ['$root', '$other'];
      const { mx, room, store } = setupBatch(ids, [makePerTagEvent('$root', 'snoozed', snooze)]);
      const error = new Error('Clear failed');
      const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      const snoozeKey = buildPerTagStateKey('$root', 'snoozed');
      sendStateEvent.mockImplementation((_roomId, _type, _content, stateKey: string) =>
        stateKey === snoozeKey ? Promise.reject(error) : acknowledgeWrite()
      );

      const result = await resolveThreadsBatch(mx, room, ids, store);

      expect(result).toEqual({ resolvedIds: ids, failedIds: [] });
      expect(pendingTags(room, '$root')?.tags.resolved).toBeDefined();
      expect(store.get(threadResolveUndoStackAtom).at(-1)?.batch?.[0]?.snooze?.metadata).toEqual(
        snooze
      );
      expect(consoleError).toHaveBeenCalledWith(
        expect.stringContaining('failed to clear its snooze'),
        '$root',
        error
      );
    });

    it('prunes duplicate Undo items and unwraps a batch after a manual reopen', async () => {
      const ids = ['$root', '$second', '$third', '$fourth'];
      const { mx, room, store } = setupBatch(ids);
      const second = { threadRootId: '$second', title: 'Second thread' };
      const third = { threadRootId: '$third', title: 'Third thread' };
      store.set(threadResolveUndoStackAtom, [
        {
          roomId: room.roomId,
          threadRootId: '$root',
          batch: [{ threadRootId: '$root' }, second, third],
        },
        { roomId: room.roomId, threadRootId: '$fourth' },
      ]);

      await resolveThreadsBatch(mx, room, ['$root', '$fourth'], store);

      const stack = store.get(threadResolveUndoStackAtom);
      expect(stack).toMatchObject([
        { roomId: room.roomId, threadRootId: '$second', batch: [second, third] },
        {
          roomId: room.roomId,
          threadRootId: '$root',
          batch: [{ threadRootId: '$root' }, { threadRootId: '$fourth' }],
        },
      ]);

      await setThreadResolved(mx, room, '$second', false, store);

      expect(store.get(threadResolveUndoStackAtom)).toEqual([
        { roomId: room.roomId, ...third },
        stack.at(-1),
      ]);
    });

    it('limits concurrent writes to four and attempts the whole Undo after an error', async () => {
      const ids = ['$root', '$second', '$third', '$fourth', '$fifth'];
      const { mx, room, store } = setupBatch(ids);
      const firstError = new Error('First reopen failed');
      const firstFailKey = buildPerTagStateKey('$root', 'resolved');
      const thirdFailKey = buildPerTagStateKey('$third', 'resolved');
      let reopening = false;
      let inFlight = 0;
      let peak = 0;
      sendStateEvent.mockImplementation(async (_roomId, _type, _content, stateKey: string) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await Promise.resolve();
        // The first item fails after the third, but its error should still be the cause.
        if (reopening && stateKey === firstFailKey) await Promise.resolve();
        inFlight -= 1;
        if (reopening && stateKey === firstFailKey) throw firstError;
        if (reopening && stateKey === thirdFailKey) throw new Error('Third reopen failed');
        return { event_id: `$write-${stateKey}` };
      });

      await resolveThreadsBatch(mx, room, ids, store);
      expect(peak).toBe(4);

      reopening = true;
      peak = 0;
      sendStateEvent.mockClear();
      const undo = pop(mx, store);
      await expect(undo).rejects.toBeInstanceOf(BatchUndoError);
      await expect(undo).rejects.toMatchObject({
        roomId: room.roomId,
        cause: firstError,
        failedItems: [{ threadRootId: '$root' }, { threadRootId: '$third' }],
      });
      expect(peak).toBe(4);
      expect(sendStateEvent).toHaveBeenCalledTimes(ids.length);
      for (const id of ['$second', '$fourth', '$fifth']) {
        expect(pendingTags(room, id)?.tags).toEqual({});
      }
    });
  });

  it.each(['setResolved', 'addTag', 'setUnresolved', 'removeTag'] as const)(
    'blocks pinned resolution through %s',
    async (operation) => {
      const room = makeRoom();
      const readState = room.getLiveTimeline().getState;
      room.getLiveTimeline = () =>
        ({
          getState: () => ({
            ...readState(EventTimeline.FORWARDS),
            getStateEvents: (type: string, stateKey?: string) =>
              type === 'm.room.pinned_events'
                ? new MatrixEvent({ type, state_key: '', content: { pinned: ['$root'] } })
                : stateKey === undefined
                  ? readState(EventTimeline.FORWARDS)?.getStateEvents(type)
                  : readState(EventTimeline.FORWARDS)?.getStateEvents(type, stateKey),
          }),
        }) as never;
      let snapshot!: ReturnType<typeof useMutateThreadTags>;
      let renderer!: ReturnType<typeof create>;
      act(() => {
        renderer = create(
          React.createElement(Harness, {
            room,
            onRender: (value) => {
              snapshot = value;
            },
          })
        );
      });
      await act(async () => {
        if (operation === 'setResolved') await snapshot.setResolved('$root', true);
        else if (operation === 'setUnresolved') await snapshot.setResolved('$root', false);
        else if (operation === 'removeTag') await snapshot.removeTag('$root', 'resolved');
        else await snapshot.addTag('$root', 'resolved');
      });
      expect(sendStateEvent).not.toHaveBeenCalled();
      expect(pendingTags(room, '$root')).toBeUndefined();
      expect(snapshot.error).toBeInstanceOf(Error);
      renderer.unmount();
    }
  );

  it('allows another thread to resolve while suppressing duplicate writes to a pending thread', async () => {
    let finishFirst!: () => void;
    let rejectSecond!: (error: Error) => void;
    sendStateEvent
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finishFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, reject) => {
            rejectSecond = reject;
          })
      );
    const room = makeRoom([], { $second: makeThreadRootEvent('$second') });
    let snapshot!: ReturnType<typeof useMutateThreadTags>;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });
    let first!: Promise<void>;
    let second!: Promise<void>;
    act(() => {
      first = snapshot.setResolved('$root', true);
      void snapshot.setResolved('$root', true);
      second = snapshot.setResolved('$second', true);
    });

    expect(sendStateEvent).toHaveBeenCalledTimes(2);
    expect(sendStateEvent.mock.calls.map((call) => call[3])).toEqual([
      '["$root","resolved"]',
      '["$second","resolved"]',
    ]);
    expect(snapshot.updatingThreadRootIds).toEqual(new Set(['$root', '$second']));

    await act(async () => {
      finishFirst();
      await first;
    });
    expect(snapshot.updating).toBe(true);
    expect(snapshot.updatingThreadRootIds).toEqual(new Set(['$second']));

    await act(async () => {
      rejectSecond(new Error('Save failed'));
      await second;
    });
    expect(snapshot.updating).toBe(false);
    expect(snapshot.updatingThreadRootIds.size).toBe(0);
    expect(pendingTags(room, '$second')).toBeUndefined();
    expect(pendingTags(room, '$root')?.tags.resolved).toBeDefined();

    await act(async () => {
      await snapshot.setResolved('$second', true);
    });
    expect(sendStateEvent).toHaveBeenCalledTimes(3);
    expect(snapshot.error).toBeNull();
    renderer.unmount();
  });

  it('writes new tags to canonical per-tag state keys and seeds aggregated pending state', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO_1));
    const room = makeRoom();

    let snapshot: ReturnType<typeof useMutateThreadTags> | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });

    await act(async () => {
      await snapshot?.addTag('$root', 'bug');
    });

    expect(sendStateEvent).toHaveBeenCalledTimes(1);
    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      {
        set_by: '@alice:example.org',
        set_at: ISO_1,
      },
      '["$root","bug"]'
    );
    expect(pendingTags(room, '$root')).toEqual({
      tags: {
        bug: {
          set_by: '@alice:example.org',
          set_at: ISO_1,
        },
      },
    });

    renderer.unmount();
  });

  it('uses the validated thread root id for per-tag state keys and pending state', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO_1));
    const room = makeRoom();
    mockedGetValidThreadRootEvent.mockReturnValue(makeThreadRootEvent('$validated-root'));

    let snapshot: ReturnType<typeof useMutateThreadTags> | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });

    await act(async () => {
      await snapshot?.addTag('$unvalidated-root', 'bug');
    });

    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      {
        set_by: '@alice:example.org',
        set_at: ISO_1,
      },
      '["$validated-root","bug"]'
    );
    expect(pendingTags(room, '$validated-root')).toEqual({
      tags: {
        bug: {
          set_by: '@alice:example.org',
          set_at: ISO_1,
        },
      },
    });
    expect(pendingTags(room, '$unvalidated-root')).toBeUndefined();

    renderer.unmount();
  });

  it('removes a tag by sending a per-tag tombstone and preserving other merged tags in pending state', async () => {
    const room = makeRoom([
      makeLegacyThreadTagsEvent('$root', {
        bug: { set_by: '@alice:example.org', set_at: ISO_1 },
      }),
      makePerTagEvent('$root', 'feature', {
        set_by: '@alice:example.org',
        set_at: ISO_2,
      }),
    ]);

    let snapshot: ReturnType<typeof useMutateThreadTags> | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });

    await act(async () => {
      await snapshot?.removeTag('$root', 'feature');
    });

    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      {},
      '["$root","feature"]'
    );
    expect(pendingTags(room, '$root')).toEqual({
      tags: {
        bug: { set_by: '@alice:example.org', set_at: ISO_1 },
      },
    });

    renderer.unmount();
  });

  it.each(['current ack', 'old ack', 'old rejection'])(
    'handles a Reopen echo before %s',
    async (completion) => {
      const events: MatrixEvent[] = [];
      const room = makeRoom(events);
      const mx = makeClient(room);
      const firstWrite = deferred<{ event_id: string }>();
      sendStateEvent.mockReturnValueOnce(firstWrite.promise);
      const first = setThreadResolved(mx, room, '$root', false);
      if (completion !== 'current ack') await setThreadResolved(mx, room, '$root', false);
      const echo = makePerTagEvent('$root', 'resolved', {});
      events.push(echo);
      if (completion === 'old rejection') {
        firstWrite.reject(new Error('Failed'));
        await expect(first).rejects.toThrow('Failed');
      } else {
        firstWrite.resolve({ event_id: echo.getId()! });
        await first;
      }
      expect(pendingTags(room, '$root')).toEqual(
        completion === 'current ack' ? undefined : { tags: {} }
      );
    }
  );

  it.each(['outgoing', 'incoming'])(
    'clears a pending snooze during an account switch only if it belongs to the outgoing room (%s)',
    async (snoozeOwner) => {
      const outgoing = makeRoom();
      const incoming = makeRoom();
      const alice = new MatrixClient({
        baseUrl: 'https://example.org',
        userId: '@alice:example.org',
      });
      const bob = new MatrixClient({ baseUrl: 'https://example.org', userId: '@bob:example.org' });
      const outgoingPut = vi.spyOn(alice, 'sendStateEvent').mockResolvedValue({ event_id: '$a' });
      vi.spyOn(bob, 'sendStateEvent').mockResolvedValue({ event_id: '$b' });
      const store = createStore();
      if (snoozeOwner === 'outgoing') {
        await writeThreadTag(alice, outgoing, '$root', 'snoozed', true, { set_at: ISO_1 });
      }
      const put = deferred<{ event_id: string }>();
      outgoingPut.mockClear().mockReturnValueOnce(put.promise);
      const resolving = setThreadResolved(alice, outgoing, '$root', true, store);
      markClientDeactivated(alice);
      forgetAccountState(store);
      if (snoozeOwner === 'incoming') {
        await writeThreadTag(bob, incoming, '$root', 'snoozed', true, { set_at: ISO_2 });
      }
      put.resolve({ event_id: '$resolve' });
      await resolving;

      expect(outgoingPut.mock.calls.map((call) => call[3])).toEqual([
        buildPerTagStateKey('$root', 'resolved'),
        ...(snoozeOwner === 'outgoing' ? [buildPerTagStateKey('$root', 'snoozed')] : []),
      ]);
      if (snoozeOwner === 'outgoing') expect(outgoingPut.mock.lastCall?.[2]).toEqual({});
      expect(getEffectiveThreadTags(outgoing, '$root').tags.snoozed).toBeUndefined();
      expect(getEffectiveThreadTags(incoming, '$root').tags).toEqual(
        snoozeOwner === 'incoming' ? { snoozed: { set_by: '@bob:example.org', set_at: ISO_2 } } : {}
      );
      expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
    }
  );

  it('does not skip the queued fifth Resolve because the incoming room resolved it', async () => {
    const ids = ['$root', '$second', '$third', '$fourth', '$fifth'];
    const roots = Object.fromEntries(ids.map((id) => [id, makeStandaloneMessageEvent(id)]));
    const outgoing = makeRoom([], roots);
    const incoming = makeRoom([], roots);
    const alice = makeClient(outgoing);
    const bob = new MatrixClient({ baseUrl: 'https://example.org', userId: '@bob:example.org' });
    vi.spyOn(bob, 'sendStateEvent').mockResolvedValue({ event_id: '$b' });
    const store = createStore();
    const put = deferred<{ event_id: string }>();
    sendStateEvent.mockReturnValue(put.promise);
    const resolving = resolveThreadsBatch(alice, outgoing, ids, store);
    expect(sendStateEvent).toHaveBeenCalledTimes(4);
    markClientDeactivated(alice);
    forgetAccountState(store);
    await writeThreadTag(bob, incoming, '$fifth', 'resolved', true);
    put.resolve({ event_id: '$resolve' });

    await expect(resolving).resolves.toEqual({ resolvedIds: ids, failedIds: [] });
    expect(sendStateEvent.mock.lastCall?.[3]).toBe(buildPerTagStateKey('$fifth', 'resolved'));
    expect(getEffectiveThreadTags(outgoing, '$fifth').tags.resolved?.set_by).toBe(
      '@alice:example.org'
    );
    expect(getEffectiveThreadTags(incoming, '$fifth').tags.resolved?.set_by).toBe(
      '@bob:example.org'
    );
    expect(store.get(threadResolveUndoStackAtom)).toEqual([]);
  });

  it('keeps an incomplete state response unconfirmed even when old metadata matches', async () => {
    vi.useFakeTimers();
    const snooze = { set_by: '@alice:example.org', set_at: ISO_1, data: { until: ISO_2 } };
    const room = makeRoom([makePerTagEvent('$root', 'snoozed', snooze)]);
    sendStateEvent.mockResolvedValueOnce(undefined);

    await writeThreadTag(makeClient(room), room, '$root', 'snoozed', true, snooze);
    settlePendingThreadTags(room, '$root', { tags: { snoozed: snooze } });

    expect(hasPendingThreadTags(room, '$root', 'snoozed')).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(hasPendingThreadTags(room, '$root', 'snoozed')).toBe(false);
  });

  it.each(['rejection', 'expiry'])('rolls back a pending Reopen on %s', async (outcome) => {
    vi.useFakeTimers();
    const events: MatrixEvent[] = [];
    const room = makeRoom(events);
    const mx = makeClient(room);
    await writeThreadTag(mx, room, '$root', 'resolved', true, { set_at: ISO_1 });
    if (outcome === 'rejection') sendStateEvent.mockRejectedValueOnce(new Error('Reopen failed'));
    const reopening = setThreadResolved(mx, room, '$root', false);
    const resolved = { set_by: '@alice:example.org', set_at: ISO_1 };
    events.push(makePerTagEvent('$root', 'resolved', resolved));
    expect(pendingTags(room, '$root')).toEqual({ tags: {} });
    if (outcome === 'rejection') {
      await expect(reopening).rejects.toThrow('Reopen failed');
    } else {
      await reopening;
      await vi.advanceTimersByTimeAsync(14_999);
      expect(hasPendingThreadTags(room, '$root', 'resolved')).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(pendingTags(room, '$root')).toBeUndefined();
    expect(getEffectiveThreadTags(room, '$root').tags.resolved).toEqual(resolved);
  });

  it('writes resolved as a normal canonical per-tag record', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO_2));
    const room = makeRoom([
      makeLegacyThreadTagsEvent('$root', {
        bug: { set_by: '@alice:example.org', set_at: ISO_1 },
      }),
    ]);

    const store = createStore();
    let snapshot: ReturnType<typeof useMutateThreadTags> | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(
          Provider,
          { store },
          React.createElement(Harness, {
            room,
            onRender: (value) => {
              snapshot = value;
            },
          })
        )
      );
    });

    await act(async () => {
      await snapshot?.setResolved('$root', true);
    });

    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      {
        set_by: '@alice:example.org',
        set_at: ISO_2,
      },
      '["$root","resolved"]'
    );
    expect(pendingTags(room, '$root')).toEqual({
      tags: {
        bug: { set_by: '@alice:example.org', set_at: ISO_1 },
        resolved: { set_by: '@alice:example.org', set_at: ISO_2 },
      },
    });

    expect(store.get(threadResolveUndoStackAtom)).toEqual([
      { roomId: room.roomId, threadRootId: '$root', title: 'Root' },
    ]);
    renderer.unmount();
  });

  it('ends a snooze when resolving, so reopening does not bring it back', async () => {
    const room = makeRoom([
      makePerTagEvent('$root', 'snoozed', {
        set_by: '@alice:example.org',
        set_at: ISO_1,
        data: { until: '2099-01-01T00:00:00.000Z' },
      }),
    ]);
    let snapshot: ReturnType<typeof useMutateThreadTags> | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });

    await act(async () => {
      await snapshot?.setResolved('$root', true);
    });
    expect(sendStateEvent.mock.calls.map((call) => [call[3], call[2]])).toEqual([
      ['["$root","resolved"]', expect.objectContaining({ set_by: '@alice:example.org' })],
      ['["$root","snoozed"]', {}],
    ]);

    // Without a snooze, or when reopening, only the resolved tag is written.
    sendStateEvent.mockClear();
    const plain = makeRoom([]);
    act(() => {
      renderer.update(
        React.createElement(Harness, {
          room: plain,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });
    await act(async () => {
      await snapshot?.setResolved('$root', true);
    });
    await act(async () => {
      await snapshot?.setResolved('$root', false);
    });
    expect(sendStateEvent.mock.calls.map((call) => call[3])).toEqual([
      '["$root","resolved"]',
      '["$root","resolved"]',
    ]);
    renderer.unmount();
  });

  it('resolves a standalone zero-reply root without requiring an SDK thread model', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO_2));
    const room = makeRoom([], {
      $standalone: makeStandaloneMessageEvent('$standalone'),
    });

    let snapshot: ReturnType<typeof useMutateThreadTags> | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });

    await act(async () => {
      await snapshot?.setResolved('$standalone', true);
    });

    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      {
        set_by: '@alice:example.org',
        set_at: ISO_2,
      },
      '["$standalone","resolved"]'
    );
    expect(pendingTags(room, '$standalone')).toEqual({
      tags: {
        resolved: { set_by: '@alice:example.org', set_at: ISO_2 },
      },
    });

    renderer.unmount();
  });

  it('adds tags to confirmed standalone roots shown in the compact view', async () => {
    const room = makeRoom([], {
      $standalone: makeStandaloneMessageEvent('$standalone'),
    });

    let snapshot: ReturnType<typeof useMutateThreadTags> | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });

    await act(async () => {
      await snapshot?.addTag('$standalone', 'triage');
    });

    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      expect.objectContaining({ set_by: '@alice:example.org' }),
      '["$standalone","triage"]'
    );
    expect(snapshot?.error).toBeNull();

    renderer.unmount();
  });

  it('unresolves by writing a per-tag tombstone', async () => {
    const room = makeRoom([
      makeLegacyThreadTagsEvent('$root', {
        bug: { set_by: '@alice:example.org', set_at: ISO_1 },
      }),
      makePerTagEvent('$root', 'resolved', {
        set_by: '@alice:example.org',
        set_at: ISO_2,
      }),
    ]);

    let snapshot: ReturnType<typeof useMutateThreadTags> | undefined;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });

    await act(async () => {
      await snapshot?.setResolved('$root', false);
    });

    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      {},
      '["$root","resolved"]'
    );
    expect(pendingTags(room, '$root')).toEqual({
      tags: {
        bug: { set_by: '@alice:example.org', set_at: ISO_1 },
      },
    });

    renderer.unmount();
  });
  const renderHarness = (room: Room) => {
    let snapshot!: ReturnType<typeof useMutateThreadTags>;
    let renderer!: ReturnType<typeof create>;
    act(() => {
      renderer = create(
        React.createElement(Harness, {
          room,
          onRender: (value) => {
            snapshot = value;
          },
        })
      );
    });
    return { renderer, current: () => snapshot };
  };

  it('snooze sends the tag with until in UTC and a note', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO_1));
    const room = makeRoom();
    const { renderer, current } = renderHarness(room);

    let written: boolean | undefined;
    await act(async () => {
      written = await current().snooze('$root', new Date('2026-11-14T09:00:00+01:00'), 'check CI');
    });
    expect(written).toBe(true);

    const content = {
      set_by: '@alice:example.org',
      set_at: ISO_1,
      note: 'check CI',
      data: { until: '2026-11-14T08:00:00.000Z' },
    };
    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      content,
      '["$root","snoozed"]'
    );
    expect(pendingTags(room, '$root')).toEqual({ tags: { snoozed: content } });
    expect(current().error).toBeNull();
    renderer.unmount();
  });

  it('snooze leaves out an empty note', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO_1));
    const { renderer, current } = renderHarness(makeRoom());

    await act(async () => {
      await current().snooze('$root', new Date('2026-11-14T08:00:00Z'));
    });

    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      { set_by: '@alice:example.org', set_at: ISO_1, data: { until: '2026-11-14T08:00:00.000Z' } },
      '["$root","snoozed"]'
    );
    renderer.unmount();
  });

  it('unsnooze sends empty content', async () => {
    const room = makeRoom([
      makePerTagEvent('$root', 'snoozed', {
        set_by: '@alice:example.org',
        set_at: ISO_1,
        data: { until: '2099-01-01T00:00:00Z' },
      }),
    ]);
    const { renderer, current } = renderHarness(room);

    await act(async () => {
      await current().unsnooze('$root');
    });

    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      {},
      '["$root","snoozed"]'
    );
    expect(pendingTags(room, '$root')).toEqual({ tags: {} });
    renderer.unmount();
  });

  it('refuses a past time and a pinned thread', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO_2));
    const room = makeRoom();
    const { renderer, current } = renderHarness(room);

    let written: boolean | undefined;
    await act(async () => {
      written = await current().snooze('$root', new Date(ISO_2));
    });
    expect(written).toBe(false);
    expect(current().error?.message).toBe('Snooze time must be in the future.');
    await act(async () => {
      await current().snooze('$root', new Date(Number.NaN));
    });
    expect(current().error?.message).toBe('Snooze time must be in the future.');
    expect(sendStateEvent).not.toHaveBeenCalled();
    renderer.unmount();

    const readState = room.getLiveTimeline().getState;
    room.getLiveTimeline = () =>
      ({
        getState: () => ({
          ...readState(EventTimeline.FORWARDS),
          getStateEvents: (type: string, stateKey?: string) =>
            type === 'm.room.pinned_events'
              ? new MatrixEvent({ type, state_key: '', content: { pinned: ['$root'] } })
              : stateKey === undefined
                ? readState(EventTimeline.FORWARDS)?.getStateEvents(type)
                : readState(EventTimeline.FORWARDS)?.getStateEvents(type, stateKey),
        }),
      }) as never;
    const pinned = renderHarness(room);
    await act(async () => {
      written = await pinned.current().snooze('$root', new Date('2026-11-14T08:00:00Z'));
    });
    expect(written).toBe(false);
    expect(pinned.current().error?.message).toBe('Pinned threads cannot be snoozed.');
    expect(sendStateEvent).not.toHaveBeenCalled();
    expect(pendingTags(room, '$root')).toBeUndefined();

    // A snooze set before the pin can still be lifted.
    await act(async () => {
      await pinned.current().unsnooze('$root');
    });
    expect(sendStateEvent).toHaveBeenCalledWith(
      '!room:example.org',
      MINDROOM_THREAD_TAGS_EVENT,
      {},
      '["$root","snoozed"]'
    );
    pinned.renderer.unmount();
  });
});
