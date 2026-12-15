import React, { useEffect } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ClientEvent, createClient, MatrixEvent, Room } from 'matrix-js-sdk';
import { act, create } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { observedRoomEvent, SENDER_IGNORED, useRoomEvent } from './useRoomEvent';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import { usePinnedThreadEvents } from '../../threads/usePinnedThreadEvents';

const pins = vi.hoisted(() => ({ ids: ['$old', '$reply', '$deleted'] }));
vi.mock('../threads/useThreadPinning', () => ({ usePinnedEventIds: () => pins.ids }));

const fetchRoomEventMock = vi.fn();
const getCryptoMock = vi.fn();
const loadCachedRoomEventMock = vi.fn();
const loadCachedThreadEventMock = vi.fn();
const useActiveSessionMock = vi.fn();
const matrixClientMock = createClient({
  baseUrl: 'https://example.org',
  userId: '@alice:example.org',
});
vi.spyOn(matrixClientMock, 'fetchRoomEvent').mockImplementation((...args) =>
  fetchRoomEventMock(...args)
);
vi.spyOn(matrixClientMock, 'getCrypto').mockImplementation(() => getCryptoMock());

vi.mock('../../matrix/hooks/useMatrixClient', () => ({
  useMatrixClient: () => matrixClientMock,
}));

vi.mock('../../matrix/session/useSessionStore', () => ({
  useActiveSession: () => useActiveSessionMock(),
}));

vi.mock('./eventRepository', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./eventRepository')>()),
  loadCachedRoomEvent: (...args: unknown[]) => loadCachedRoomEventMock(...args),
  loadCachedThreadEvent: (...args: unknown[]) => loadCachedThreadEventMock(...args),
}));

const flushAsyncWork = async (ticks = 5) => {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  }
};

const makeRoom = () =>
  ({
    findEventById: vi.fn(() => undefined),
    findTimelineEventById: vi.fn(() => undefined),
    getUnfilteredTimelineSet: () => ({ getTimelines: () => [] }),
    on: vi.fn(),
    removeListener: vi.fn(),
    roomId: '!room:example.org',
  }) as any;

const makeRawEvent = (eventId: string) => ({
  content: { body: `body-${eventId}` },
  event_id: eventId,
  origin_server_ts: 123,
  type: 'm.room.message',
});

const EventProbe = ({
  eventId,
  getLocally,
  onEvent,
  options,
  room = makeRoom(),
}: {
  eventId: string;
  getLocally?: () => MatrixEvent | undefined;
  onEvent: (event: MatrixEvent | undefined | null) => void;
  options?: { threadId?: string; current?: boolean };
  room?: Room;
}) => {
  const event = useRoomEvent(room, eventId, getLocally, options);

  useEffect(() => {
    onEvent(event === SENDER_IGNORED || event === null ? null : observedRoomEvent(event));
  }, [event, onEvent]);

  return null;
};

describe('useRoomEvent', () => {
  it.each(['detached', 'restored into the SDK timeline'])(
    'does not display a persisted target (%s) when the server has redacted it',
    async (placement) => {
      const room = new Room('!room:example.org', matrixClientMock, '@alice:example.org');
      const raw = { ...makeRawEvent('$notice'), room_id: room.roomId };
      useActiveSessionMock.mockReturnValue({ sessionId: 'session' });
      loadCachedRoomEventMock.mockResolvedValue(raw);
      if (placement === 'restored into the SDK timeline') {
        const stale = new MatrixEvent(raw);
        room.getUnfilteredTimelineSet().addLiveEvent(stale, { addToState: false });
        expect(room.findTimelineEventById('$notice')).toBe(stale);
      }
      fetchRoomEventMock.mockResolvedValue({
        ...raw,
        content: {},
        unsigned: { redacted_because: { event_id: '$deletion' } },
      });
      const onEvent = vi.fn<(event: MatrixEvent | undefined | null) => void>();
      const queryClient = new QueryClient();
      let renderer: ReturnType<typeof create> | undefined;
      try {
        await act(async () => {
          renderer = create(
            React.createElement(
              QueryClientProvider,
              { client: queryClient },
              React.createElement(EventProbe, {
                eventId: '$notice',
                onEvent,
                options: { current: true },
                room,
              })
            )
          );
        });
        await act(async () => {
          await flushAsyncWork();
        });
        expect(loadCachedRoomEventMock).not.toHaveBeenCalled();
        expect(fetchRoomEventMock).toHaveBeenCalledWith(room.roomId, '$notice', {
          abortSignal: expect.any(AbortSignal),
        });
        expect(onEvent.mock.calls.map(([event]) => event?.getOriginalContent())).toEqual([
          undefined,
          {},
        ]);
        expect(onEvent.mock.lastCall?.[0]?.isRedacted()).toBe(true);
      } finally {
        act(() => renderer?.unmount());
        queryClient.clear();
      }
    }
  );

  it('refreshes a remounted preview on synced edits, scoped to its room and target', async () => {
    const alice = '@alice:example.org';
    const first = new Room('!first:example.org', matrixClientMock, alice);
    const second = new Room('!second:example.org', matrixClientMock, alice);
    const edit = (room: Room, target: string, n: number) =>
      new MatrixEvent({
        ...makeRawEvent(`$edit-${n}`),
        room_id: room.roomId,
        sender: alice,
        origin_server_ts: 123 + n,
        content: {
          'm.relates_to': { rel_type: 'm.replace', event_id: target },
          'm.new_content': { body: 'Updated reply' },
        },
      });
    const stop = keepSyncedEdits(matrixClientMock);
    fetchRoomEventMock.mockImplementation((roomId: string, id: string) =>
      Promise.resolve({ ...makeRawEvent(id), room_id: roomId, sender: alice })
    );
    const queryClient = new QueryClient();
    const resetQueries = vi.spyOn(queryClient, 'resetQueries');
    const onEvent = vi.fn();
    const mount = (room: Room) =>
      React.createElement(
        QueryClientProvider,
        { client: queryClient },
        React.createElement(EventProbe, {
          room,
          eventId: '$reply',
          onEvent,
          options: { current: true },
        })
      );
    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(mount(first));
      });
      await act(() => flushAsyncWork());
      expect(onEvent.mock.lastCall?.[0]?.getContent().body).toBe('body-$reply');

      // Leave the query cached when the reader leaves and returns to the room.
      onEvent.mockClear();
      await act(async () => {
        renderer?.unmount();
        renderer = create(mount(first));
      });
      await act(() => flushAsyncWork());
      expect(onEvent.mock.calls.map(([event]) => event?.getContent().body)).toEqual([
        undefined,
        'body-$reply',
      ]);

      const firstEdit = edit(first, '$reply', 1);
      fetchRoomEventMock.mockResolvedValueOnce({
        ...makeRawEvent('$reply'),
        sender: alice,
        unsigned: { 'm.relations': { 'm.replace': firstEdit.event } },
      });
      await act(async () => {
        matrixClientMock.emit(ClientEvent.Event, firstEdit);
        await flushAsyncWork();
      });
      expect(resetQueries).toHaveBeenCalledTimes(1);
      expect(fetchRoomEventMock).toHaveBeenCalledTimes(3);
      expect(onEvent.mock.lastCall?.[0]?.getContent().body).toBe('Updated reply');
      await act(async () => {
        renderer?.update(mount(second));
      });
      await act(async () => {
        matrixClientMock.emit(ClientEvent.Event, edit(first, '$reply', 2));
        matrixClientMock.emit(ClientEvent.Event, edit(second, '$other', 3));
        await flushAsyncWork();
      });
      expect(resetQueries).toHaveBeenCalledTimes(1);
      await act(async () => {
        matrixClientMock.emit(ClientEvent.Event, edit(second, '$reply', 4));
        await flushAsyncWork();
      });
      expect(resetQueries).toHaveBeenCalledTimes(2);
      const finalCalls = vi.mocked(matrixClientMock.fetchRoomEvent).mock.calls.slice(-2);
      expect(finalCalls).toEqual([
        [second.roomId, '$reply', { abortSignal: expect.any(AbortSignal) }],
        [second.roomId, '$edit-4', { abortSignal: expect.any(AbortSignal) }],
      ]);
      expect(finalCalls[0]?.[2]?.abortSignal).toBe(finalCalls[1]?.[2]?.abortSignal);
    } finally {
      act(() => renderer?.unmount());
      stop();
      queryClient.clear();
    }
  });

  it.each(['$reply', '$edit'])(
    'refreshes a mounted preview when %s is redacted off the timeline',
    async (redacts) => {
      const sender = '@alice:example.org';
      const room = new Room('!room:example.org', matrixClientMock, sender);
      const original = { ...makeRawEvent('$reply'), sender, room_id: room.roomId };
      const edited = {
        ...original,
        unsigned: {
          'm.relations': {
            'm.replace': {
              ...makeRawEvent('$edit'),
              sender,
              room_id: room.roomId,
              origin_server_ts: 124,
              content: {
                'm.relates_to': { rel_type: 'm.replace', event_id: '$reply' },
                'm.new_content': { body: 'Edited preview' },
              },
            },
          },
        },
      };
      const redaction = {
        type: 'm.room.redaction',
        event_id: '$redaction',
        sender,
        content: { redacts },
      };
      fetchRoomEventMock.mockResolvedValue(edited);
      const onEvent = vi.fn<(event: MatrixEvent | undefined | null) => void>();
      const queryClient = new QueryClient();
      let renderer: ReturnType<typeof create> | undefined;
      try {
        await act(async () => {
          renderer = create(
            React.createElement(
              QueryClientProvider,
              { client: queryClient },
              React.createElement(EventProbe, {
                eventId: '$reply',
                onEvent,
                options: { current: true },
                room,
              })
            )
          );
        });
        await act(() => flushAsyncWork());
        expect(room.findEventById(redacts)).toBeUndefined();
        expect(onEvent.mock.lastCall?.[0]?.getContent().body).toBe('Edited preview');
        await act(async () => {
          matrixClientMock.emit(
            ClientEvent.Event,
            new MatrixEvent({ ...redaction, room_id: '!elsewhere:example.org' })
          );
          await flushAsyncWork();
        });
        expect(fetchRoomEventMock).toHaveBeenCalledTimes(1);

        const event = new MatrixEvent({ ...redaction, room_id: room.roomId });
        const removesTarget = redacts === '$reply';
        fetchRoomEventMock.mockResolvedValue(
          removesTarget
            ? { ...original, content: {}, unsigned: { redacted_because: event.event } }
            : original
        );
        await act(async () => {
          matrixClientMock.emit(ClientEvent.Event, event);
          await flushAsyncWork();
        });
        expect(fetchRoomEventMock).toHaveBeenCalledTimes(2);
        expect(onEvent.mock.lastCall?.[0]?.isRedacted()).toBe(removesTarget);
        expect(onEvent.mock.lastCall?.[0]?.getContent().body).toBe(
          removesTarget ? undefined : original.content.body
        );
      } finally {
        act(() => renderer?.unmount());
        queryClient.clear();
      }
    }
  );

  it('skips reading a pin from IndexedDB without an active session', async () => {
    pins.ids = ['$old'];
    useActiveSessionMock.mockReturnValue(undefined);
    fetchRoomEventMock.mockResolvedValue(makeRawEvent('$old'));
    const room = new Room('!room:example.org', matrixClientMock, '@alice:example.org');
    function Probe() {
      usePinnedThreadEvents(room, true);
      return null;
    }
    let renderer!: ReturnType<typeof create>;
    try {
      await act(async () => {
        renderer = create(React.createElement(Probe));
      });
      expect(loadCachedRoomEventMock).not.toHaveBeenCalled();
      expect(fetchRoomEventMock).toHaveBeenCalledOnce();
      expect(room.getKnownEvent('$old')?.getId()).toBe('$old');
    } finally {
      act(() => renderer.unmount());
    }
  });
  afterEach(() => {
    pins.ids = ['$old', '$reply', '$deleted'];
    fetchRoomEventMock.mockReset();
    getCryptoMock.mockReset();
    loadCachedRoomEventMock.mockReset();
    loadCachedThreadEventMock.mockReset();
    useActiveSessionMock.mockReset();
  });

  it('uses local thread event lookups before cache or network', async () => {
    const localEvent = new MatrixEvent(makeRawEvent('$local'));
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue({ sessionId: 'session-1' });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$local',
              getLocally: () => localEvent,
              onEvent,
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork();
      });

      expect(onEvent).toHaveBeenLastCalledWith(localEvent);
      expect(loadCachedThreadEventMock).not.toHaveBeenCalled();
      expect(loadCachedRoomEventMock).not.toHaveBeenCalled();
      expect(fetchRoomEventMock).not.toHaveBeenCalled();
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  it('hydrates a thread reply target from thread cache before network', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue({ sessionId: 'session-1' });
    loadCachedThreadEventMock.mockResolvedValue(makeRawEvent('$thread-reply'));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$thread-reply',
              onEvent,
              options: { threadId: '$thread-root' },
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(10);
      });

      const resolvedEvent = onEvent.mock.calls.at(-1)?.[0] as MatrixEvent | undefined;
      expect(resolvedEvent?.getId()).toBe('$thread-reply');
      expect(loadCachedThreadEventMock).toHaveBeenCalledWith(
        'session-1',
        '!room:example.org',
        '$thread-root',
        '$thread-reply'
      );
      expect(fetchRoomEventMock).not.toHaveBeenCalled();
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  it('hydrates a reply target from room cache before network', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue({ sessionId: 'session-1' });
    loadCachedThreadEventMock.mockResolvedValue(undefined);
    loadCachedRoomEventMock.mockResolvedValue(makeRawEvent('$room-reply'));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$room-reply',
              onEvent,
              options: { threadId: '$thread-root' },
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(10);
      });

      const resolvedEvent = onEvent.mock.calls.at(-1)?.[0] as MatrixEvent | undefined;
      expect(resolvedEvent?.getId()).toBe('$room-reply');
      expect(loadCachedRoomEventMock).toHaveBeenCalledWith(
        'session-1',
        '!room:example.org',
        '$room-reply'
      );
      expect(fetchRoomEventMock).not.toHaveBeenCalled();
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  it('falls back to network when cache reads fail', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue({ sessionId: 'session-1' });
    loadCachedThreadEventMock.mockRejectedValue(new Error('thread cache unavailable'));
    loadCachedRoomEventMock.mockRejectedValue(new Error('room cache unavailable'));
    fetchRoomEventMock.mockResolvedValue(makeRawEvent('$network-reply'));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$network-reply',
              onEvent,
              options: { threadId: '$thread-root' },
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(10);
      });

      const resolvedEvent = onEvent.mock.calls.at(-1)?.[0] as MatrixEvent | undefined;
      expect(resolvedEvent?.getId()).toBe('$network-reply');
      expect(fetchRoomEventMock).toHaveBeenCalledWith('!room:example.org', '$network-reply');
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  // The retry behavior below is driven by the hook's own per-query `retry`
  // predicate: these QueryClients deliberately do NOT set a default `retry`
  // (per-query options take precedence over defaults anyway), only a zero
  // retry delay, which the hook does not override.

  it('does not retry M_NOT_FOUND fetches and settles to null', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue(undefined);
    fetchRoomEventMock.mockRejectedValue(
      Object.assign(new Error('event not found'), { errcode: 'M_NOT_FOUND' })
    );

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: () => 0 } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$missing-forever',
              onEvent,
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(20);
      });

      expect(onEvent).toHaveBeenLastCalledWith(null);
      expect(fetchRoomEventMock).toHaveBeenCalledTimes(1);
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });

  it('retries transient fetch failures before settling to null', async () => {
    const onEvent = vi.fn();
    useActiveSessionMock.mockReturnValue(undefined);
    fetchRoomEventMock.mockRejectedValue(new Error('gateway timeout'));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retryDelay: () => 0 } },
    });

    let renderer: ReturnType<typeof create> | undefined;
    try {
      await act(async () => {
        renderer = create(
          React.createElement(
            QueryClientProvider,
            { client: queryClient },
            React.createElement(EventProbe, {
              eventId: '$flaky-fetch',
              onEvent,
            })
          )
        );
      });
      await act(async () => {
        await flushAsyncWork(30);
      });

      expect(onEvent).toHaveBeenLastCalledWith(null);
      // Initial attempt plus the predicate's failureCount < 3 retries.
      expect(fetchRoomEventMock).toHaveBeenCalledTimes(4);
    } finally {
      act(() => renderer?.unmount());
      queryClient.clear();
    }
  });
});
