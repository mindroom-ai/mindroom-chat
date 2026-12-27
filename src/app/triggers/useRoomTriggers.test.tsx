// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../matrix/protocol/activeRunsContract';
import { EXTERNAL_TRIGGER_ID_KEY, SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clientSessions, MindroomServerError } from '../computer/clientSessions';
import { MindroomTransport } from '../computer/mindroomTransport';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useRoomTriggers } from './useRoomTriggers';
import {
  clientTriggersOptions,
  invalidateTriggerQueries,
  isClientTriggersUnsupported,
  matrixTriggerGroup,
  matrixTriggersQueryKey,
  roomTriggersQueryKey,
} from './useClientTriggers';
import { matrixPeerKey } from '../lib/mindroomHttp';
import { parseRoomTriggersResponse } from './roomTriggersApi';
import { triggerRowJson } from './useRoomTriggers.test.shared';

type SendFn = (path: string, init?: RequestInit) => Promise<Response>;
const mocks = vi.hoisted(
  (): {
    send: ReturnType<typeof vi.fn<SendFn>>;
    server: { apiUrl: string | undefined; pending: boolean; transport?: MindroomTransport };
  } => ({
    send: vi.fn<SendFn>(),
    server: { apiUrl: 'https://mindroom.example.org', pending: false },
  })
);

vi.mock('../computer/useRoomMindroomServer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../computer/useRoomMindroomServer')>()),
  useRoomMindroomServer: () => ({
    ...mocks.server,
    transport:
      mocks.server.transport ??
      (mocks.server.apiUrl
        ? { key: mocks.server.apiUrl, directOrigin: mocks.server.apiUrl, send: mocks.send }
        : undefined),
  }),
}));
vi.mock('../computer/clientSessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../computer/clientSessions')>()),
  clientSessions: () => ({
    send: mocks.send,
    probe: async () => Response.json({ status: 'ok', service: 'mindroom' }),
    abortPendingSignIn: () => undefined,
  }),
}));

const makeRow = (id: string, enabled = true) => ({
  ...triggerRowJson({
    trigger_id: id,
    description: `Trigger ${id}`,
    target_room_id: '!roomA:example.org',
    enabled,
  }),
  disabled_reason: enabled ? null : 'manual',
});

const ROOM_ID = '!roomA:example.org';
const clientResponse = (...rows: ReturnType<typeof makeRow>[]) =>
  new Response(JSON.stringify({ rooms: { [ROOM_ID]: rows } }));
const mx = createClient({ baseUrl: 'https://example.org', userId: '@alice:example.org' });
const makeRoom = (roomId: string, membership = 'join'): Room =>
  ({ roomId, getMyMembership: () => membership }) as unknown as Room;

const makeWrapper = (queryClient: QueryClient, client = mx) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MatrixClientProvider value={client}>{children}</MatrixClientProvider>
      </QueryClientProvider>
    );
  };

const makeLiveRoom = () => {
  const viewer = '@alice:example.org';
  const client = createClient({ baseUrl: 'https://example.org', userId: viewer });
  const room = new Room('!roomA:example.org', client, viewer);
  vi.spyOn(room, 'getMyMembership').mockReturnValue('join');
  client.store.storeRoom(room);
  client.reEmitter.reEmit(room, [RoomEvent.Timeline, RoomStateEvent.Events]);
  return { client, room };
};

const listenerCounts = (client: MatrixClient) => [
  client.listenerCount(ClientEvent.Room),
  client.listenerCount(RoomEvent.Timeline),
  client.listenerCount(RoomStateEvent.Events),
  client.listenerCount(MatrixEventEvent.Decrypted),
  client.listenerCount(RoomEvent.MyMembership),
];

const emitTimeline = (room: Room, event: MatrixEvent, backfill = false, liveEvent?: boolean) =>
  room.emit(RoomEvent.Timeline, event, room, backfill, false, {
    timeline: room.getLiveTimeline(),
    liveEvent,
  });

const advance = (ms: number) =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
const mockGet = () => mocks.send.mockImplementation(async () => clientResponse(makeRow('tr_a')));

afterEach(() => {
  vi.useRealTimers();
  mocks.send.mockReset();
  mocks.server = { apiUrl: 'https://mindroom.example.org', pending: false };
});

describe('useRoomTriggers', () => {
  it('refetches on demand, keeps cached rows on refetch failure while setting loadFailed, and invalidates after mutations', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const room = makeRoom('!roomA:example.org');

    mocks.send.mockResolvedValueOnce(clientResponse(makeRow('tr_a')));
    const { result } = renderHook(() => useRoomTriggers(room), {
      wrapper: makeWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.triggers).toHaveLength(1));

    // Refetch network blip keeps cached rows for the header count while marking loadFailed for the dialog.
    mocks.send.mockRejectedValueOnce(new Error('network blip'));
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.triggers.map((t) => t.triggerId)).toEqual(['tr_a']);

    // Seed another room's triggers cache so we verify mutations invalidate all rooms (watch targets).
    const otherRoomKey = roomTriggersQueryKey(mx, mocks.server.apiUrl!, '!roomB:example.org');
    queryClient.setQueryData(otherRoomKey, []);

    // Toggle sends PATCH and invalidates the room-triggers prefix, clearing loadFailed when GET succeeds.
    mocks.send
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(clientResponse(makeRow('tr_a', false)));
    await act(async () => {
      await result.current.toggleTrigger('tr_a', false);
    });
    await waitFor(() => expect(result.current.triggers[0]?.enabled).toBe(false));
    expect(result.current.loadFailed).toBe(false);
    expect(queryClient.getQueryState(otherRoomKey)?.isInvalidated).toBe(true);

    // PATCH 200 leaves cached rows ready during the fetch, but loses readiness if it fails.
    let failRefresh!: (error: Error) => void;
    mocks.send.mockResolvedValueOnce(new Response(null, { status: 200 })).mockReturnValueOnce(
      new Promise<Response>((_, reject) => {
        failRefresh = reject;
      })
    );
    let toggle!: Promise<void>;
    act(() => {
      toggle = result.current.toggleTrigger('tr_a', true);
    });
    await waitFor(() => expect(result.current.triggersFetching).toBe(true));
    expect(result.current.loading).toBe(true);
    expect(result.current.triggersReady).toBe(true);
    expect(result.current.triggers[0]?.enabled).toBe(false);
    await act(async () => {
      failRefresh(new Error('refresh failed'));
      await toggle;
    });
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.triggersReady).toBe(false);
    expect(result.current.triggersFetching).toBe(false);
    expect(result.current.triggers[0]?.enabled).toBe(false);

    // Delete sends DELETE and invalidates; a rejected refetch after cached [] still marks loadFailed.
    mocks.send
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ rooms: {} }), { status: 200 }));
    await act(async () => {
      await result.current.deleteTrigger('tr_a');
    });
    await waitFor(() => expect(result.current.triggers).toEqual([]));
    expect(result.current.loadFailed).toBe(false);
    expect(result.current.triggersReady).toBe(true);
    expect(result.current.triggersFetching).toBe(false);

    mocks.send.mockRejectedValueOnce(new Error('empty refetch failed'));
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.triggers).toEqual([]);
  });

  it.each([
    [409, { disabled_reason: 'expired' }, { disabledReason: 'expired' }],
    [403, { can_manage: false }, { canManage: false }],
  ] as const)(
    'rejects a failed enable (%i) and refreshes the row in the background',
    async (status, update, expected) => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const room = makeRoom(ROOM_ID);
      const off = makeRow('tr_a', false);
      mocks.send.mockResolvedValueOnce(clientResponse(off));
      const { result } = renderHook(() => useRoomTriggers(room), {
        wrapper: makeWrapper(queryClient),
      });
      await waitFor(() => expect(result.current.triggers[0]?.disabledReason).toBe('manual'));

      let refresh!: (response: Response) => void;
      mocks.send.mockResolvedValueOnce(new Response(null, { status })).mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          refresh = resolve;
        })
      );
      await act(async () => {
        await expect(result.current.toggleTrigger('tr_a', true)).rejects.toMatchObject({
          status,
          message: `Request failed (${status}).`,
        });
      });
      expect(mocks.send.mock.lastCall?.[0]).toBe('/api/client/triggers');
      expect(result.current.triggers[0]?.disabledReason).toBe('manual');
      await act(async () => refresh(clientResponse({ ...off, ...update })));
      await waitFor(() => expect(result.current.triggers[0]).toMatchObject(expected));
    }
  );

  it.each([0, 408, 429, 503])(
    'keeps the loaded row after a transient toggle failure (%i)',
    async (status) => {
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const room = makeRoom(ROOM_ID);
      mocks.send.mockResolvedValueOnce(clientResponse(makeRow('tr_a')));
      const { result } = renderHook(() => useRoomTriggers(room), {
        wrapper: makeWrapper(queryClient),
      });
      await waitFor(() => expect(result.current.triggers[0]?.triggerId).toBe('tr_a'));
      if (status === 0)
        mocks.send.mockRejectedValueOnce(new MindroomServerError('connection lost', 0));
      else mocks.send.mockResolvedValueOnce(new Response(null, { status }));

      await act(async () => {
        await expect(result.current.toggleTrigger('tr_a', false)).rejects.toMatchObject({ status });
      });
      expect(mocks.send.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual([
        'GET',
        'PATCH',
      ]);
      expect(result.current.loadFailed).toBe(false);
      expect(result.current.triggers[0]).toMatchObject({ triggerId: 'tr_a', enabled: true });
    }
  );

  it('keeps mutations for direct trigger rows pinned during a VPN outage', async () => {
    const origin = 'https://direct.example.org';
    const matrix = vi.fn(async () => new Response(null, { status: 204 }));
    const transport = new MindroomTransport(origin, origin, clientSessions(mx, origin), {
      hasPeer: true,
      send: matrix,
    });
    mocks.server = { apiUrl: origin, pending: false, transport };
    const queryClient = new QueryClient();
    mocks.send.mockResolvedValueOnce(clientResponse(makeRow('lan')));
    const { result, unmount } = renderHook(() => useRoomTriggers(makeRoom(ROOM_ID)), {
      wrapper: makeWrapper(queryClient),
    });
    try {
      await waitFor(() => expect(result.current.triggers[0]?.triggerId).toBe('lan'));
      mocks.send.mockRejectedValue(new MindroomServerError('connection lost', 0));
      await transport.send('/api/client/triggers'); // Demote direct without changing the cached rows.
      await expect(result.current.toggleTrigger('lan', false)).rejects.toMatchObject({
        outcomeUnknown: true,
      });
      await expect(result.current.deleteTrigger('lan')).rejects.toMatchObject({
        outcomeUnknown: true,
      });
      expect(
        mocks.send.mock.calls
          .map(([, init]) => init?.method)
          .filter((method) => method === 'PATCH' || method === 'DELETE')
      ).toEqual(['PATCH', 'DELETE']);
      expect(matrix).toHaveBeenCalledOnce();
    } finally {
      unmount();
      transport.dispose();
      queryClient.clear();
    }
  });

  it('shares one live subscription and refetches only for trigger wakes and run removals', async () => {
    const queryClient = new QueryClient();
    const { client, room } = makeLiveRoom();
    const agent = '@mindroom_helper:example.org';
    let stateSerial = 0;
    const state = (type: string, content: Record<string, unknown>) =>
      new MatrixEvent({
        event_id: `$state-${++stateSerial}`,
        type,
        room_id: room.roomId,
        state_key: agent,
        sender: agent,
        origin_server_ts: Date.now(),
        content,
      });
    const setRuns = (threads: string[]) =>
      room.currentState.setStateEvents([
        state(MINDROOM_ACTIVE_RUNS_EVENT, {
          version: 1,
          updated_at: Date.now(),
          ttl_ms: 30_000,
          threads: threads.map((thread_id) => ({ thread_id })),
        }),
      ]);
    room.currentState.setStateEvents([state('m.room.member', { membership: 'join' })]);
    setRuns(['$thread1']);
    const emitMessage = (content: Record<string, unknown>, backfill = false, liveEvent?: boolean) =>
      emitTimeline(room, new MatrixEvent({ type: 'm.room.message', content }), backfill, liveEvent);
    mockGet();
    const wrapper = makeWrapper(queryClient, client);
    const baseline = listenerCounts(client);
    const first = renderHook(() => useRoomTriggers(room), { wrapper });
    const second = renderHook(() => useRoomTriggers(room), { wrapper });
    await waitFor(() => expect(second.result.current.triggers).toHaveLength(1));
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(listenerCounts(client)).toEqual(baseline.map((count) => count + 1));

    vi.useFakeTimers();
    const wake = { [SOURCE_KIND_KEY]: 'reactive_trigger' };
    setRuns([]); // A run that was already active at mount finishes on the first state update.
    await advance(250);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    setRuns(['$thread1', '$thread2']); // run start
    setRuns(['$thread1', '$thread2']); // heartbeat
    emitMessage(wake, true);
    emitMessage(wake, false, false); // A historical append, not a live message.
    emitMessage({ ...wake, 'm.relates_to': { rel_type: 'm.replace', event_id: '$wake' } });
    emitMessage({ body: 'ordinary reply' });
    await advance(300);
    expect(mocks.send).toHaveBeenCalledTimes(2);

    first.unmount();
    emitMessage(wake);
    await advance(200);
    emitMessage({ [EXTERNAL_TRIGGER_ID_KEY]: 'tr_a' });
    await advance(249);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(mocks.send).toHaveBeenCalledTimes(3);

    setRuns(['$thread2']);
    await advance(250);
    expect(mocks.send).toHaveBeenCalledTimes(4);
    client.emit(RoomEvent.MyMembership, room, 'join');
    await advance(250);
    expect(mocks.send).toHaveBeenCalledTimes(5);
    emitMessage(wake);
    second.unmount();
    await advance(250);
    expect(mocks.send).toHaveBeenCalledTimes(5);
    expect(listenerCounts(client)).toEqual(baseline);
  });

  it('invalidates after a live trigger wake decrypts but not for a backfilled wake', async () => {
    const { client, room } = makeLiveRoom();
    const baseline = listenerCounts(client);
    mockGet();
    const { result, unmount } = renderHook(() => useRoomTriggers(room), {
      wrapper: makeWrapper(new QueryClient(), client),
    });
    await waitFor(() => expect(result.current.triggers).toHaveLength(1));
    vi.useFakeTimers();
    const encrypted = (id: string, backfill = false) => {
      const event = new MatrixEvent({
        type: 'm.room.encrypted',
        event_id: id,
        room_id: room.roomId,
        content: { algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
      });
      client.reEmitter.reEmit(event, [MatrixEventEvent.Decrypted]);
      emitTimeline(room, event, backfill);
      return event;
    };
    const crypto = {
      decryptEvent: () =>
        Promise.resolve({
          clearEvent: {
            type: 'm.room.message',
            content: { [SOURCE_KIND_KEY]: 'external_trigger' },
          },
        }),
    };
    const live = encrypted('$live');
    await encrypted('$history', true).attemptDecryption(crypto as never);
    await advance(250);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    await live.attemptDecryption(crypto as never);
    await advance(249);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    unmount();
    expect(listenerCounts(client)).toEqual(baseline);
  });

  it('marks loadFailed on no server or failed first load', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const room = makeRoom('!roomA:example.org');

    mocks.server = { apiUrl: undefined, pending: false };
    const { result, rerender } = renderHook(() => useRoomTriggers(room), {
      wrapper: makeWrapper(queryClient),
    });
    expect(result.current.triggers).toEqual([]);
    expect(result.current.triggersReady).toBe(true);
    expect(result.current.loadFailed).toBe(true);
    expect(mocks.send).not.toHaveBeenCalled();

    mocks.server = { apiUrl: 'https://mindroom.example.org', pending: false };
    mocks.send.mockRejectedValue(new Error('offline'));
    rerender();
    await waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.triggers).toEqual([]);
    expect(result.current.triggersReady).toBe(false);
    expect(result.current.loadFailed).toBe(true);
  });

  it('falls back after one 404 and refreshes and mutates through the older endpoint', async () => {
    const legacy = 'https://legacy.example.org';
    mocks.server = { apiUrl: legacy, pending: false };
    const room = makeRoom(ROOM_ID);
    const roomPath = '/api/rooms/!roomA%3Aexample.org/triggers';
    mocks.send.mockImplementation(async (path, init) => {
      if (path === '/api/client/triggers') return new Response(null, { status: 404 });
      if (init?.method === 'PATCH') return new Response(null, { status: 204 });
      return new Response(JSON.stringify({ triggers: [makeRow('tr_a')] }));
    });
    const mount = () =>
      renderHook(() => useRoomTriggers(room), {
        wrapper: makeWrapper(new QueryClient()),
      });
    const { result, unmount } = mount();
    await waitFor(() => expect(result.current.triggers).toHaveLength(1));
    expect(isClientTriggersUnsupported(legacy)).toBe(true);
    await act(async () => {
      await result.current.refetch();
    });
    await act(async () => {
      await result.current.toggleTrigger('tr_a', false);
    });
    unmount();
    const remounted = mount();
    await waitFor(() => expect(remounted.result.current.triggers).toHaveLength(1));
    expect(mocks.send.mock.calls.map(([path]) => path)).toEqual([
      '/api/client/triggers',
      roomPath,
      roomPath,
      `${roomPath}/tr_a`,
      roomPath,
      roomPath,
    ]);
  });

  it.each(['network error', 'non-OK HTTP'])(
    'tries the direct room endpoint on a hybrid route after an aggregate %s',
    async (failure) => {
      const apiUrl = 'https://hybrid-room-triggers.example.org';
      const matrixSend = vi.fn(async () => new Response(null, { status: 404 }));
      const transport = new MindroomTransport('hybrid-room', apiUrl, clientSessions(mx, apiUrl), {
        send: matrixSend,
      });
      mocks.server = { apiUrl, pending: false, transport };
      const roomPath = `/api/rooms/${encodeURIComponent(ROOM_ID)}/triggers`;
      mocks.send.mockImplementation(async (path) => {
        if (path === roomPath) return Response.json({ triggers: [makeRow('direct-room')] });
        if (failure === 'network error') throw new TypeError('Failed to fetch');
        return new Response(null, { status: 500 });
      });
      try {
        const { result } = renderHook(() => useRoomTriggers(makeRoom(ROOM_ID)), {
          wrapper: makeWrapper(new QueryClient()),
        });
        await waitFor(() =>
          expect(result.current.triggers.map((row) => row.triggerId)).toEqual(['direct-room'])
        );
        expect(mocks.send.mock.calls.map(([path]) => path)).toEqual([
          '/api/client/triggers',
          roomPath,
        ]);
        expect(matrixSend).not.toHaveBeenCalled();
      } finally {
        transport.dispose();
      }
    }
  );

  it('falls back after a transport error without disabling the shared query', async () => {
    const apiUrl = 'https://cross-origin.example.org';
    mocks.server = { apiUrl, pending: false };
    const queryClient = new QueryClient();
    const room = makeRoom(ROOM_ID);
    const roomPath = `/api/rooms/${encodeURIComponent(ROOM_ID)}/triggers`;
    mocks.send.mockImplementation(async (path) => {
      if (path === roomPath) return new Response(JSON.stringify({ triggers: [makeRow('room')] }));
      throw new TypeError('Failed to fetch');
    });

    const { result, rerender } = renderHook(() => useRoomTriggers(room), {
      wrapper: makeWrapper(queryClient),
    });
    await waitFor(() => expect(result.current.triggers.map((t) => t.triggerId)).toEqual(['room']));
    expect(result.current.loadFailed).toBe(false);
    expect(isClientTriggersUnsupported(apiUrl)).toBe(false);

    mocks.send.mockRejectedValue(new TypeError('Failed to fetch'));
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(mocks.send.mock.calls.map(([path]) => path)).toEqual([
      '/api/client/triggers',
      roomPath,
      roomPath,
    ]);

    let resolveClient!: (response: Response) => void;
    const pendingClient = new Promise<Response>((resolve) => {
      resolveClient = resolve;
    });
    mocks.send.mockImplementation(async (path) => {
      if (path === '/api/client/triggers') return pendingClient;
      throw new TypeError('Failed to fetch');
    });
    act(() => {
      void invalidateTriggerQueries(queryClient, mx, { keys: [apiUrl] });
    });
    expect(
      queryClient.getQueryState(clientTriggersOptions(mx, { key: apiUrl } as never).queryKey)
    ).toMatchObject({
      status: 'pending',
      fetchStatus: 'fetching',
    });
    rerender(); // Observe the pending retry without relying on notification timing.
    expect(result.current.triggers.map((t) => t.triggerId)).toEqual(['room']);

    await act(async () => {
      resolveClient(clientResponse(makeRow('client')));
    });
    await waitFor(() =>
      expect(result.current.triggers.map((t) => t.triggerId)).toEqual(['client'])
    );
    expect(result.current.loadFailed).toBe(false);
  });

  it('ignores refetch while server resolution is pending with a provisional URL or when not joined', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const room = makeRoom('!roomA:example.org');

    mocks.server = { apiUrl: 'https://provisional.example.org', pending: true };
    const { result, rerender } = renderHook(() => useRoomTriggers(room), {
      wrapper: makeWrapper(queryClient),
    });
    expect(result.current.loading).toBe(true);
    expect(result.current.triggersReady).toBe(false);
    await act(async () => {
      await result.current.refetch();
    });
    expect(mocks.send).not.toHaveBeenCalled();

    // Settling the server enables the query and triggers a single fetch.
    mocks.server = { apiUrl: 'https://settled.example.org', pending: false };
    mocks.send.mockResolvedValueOnce(clientResponse(makeRow('tr_a')));
    rerender();
    await waitFor(() => expect(result.current.triggers).toHaveLength(1));
    expect(result.current.triggersReady).toBe(true);
    expect(mocks.send).toHaveBeenCalledTimes(1);

    // Leaving the room disables refetch again.
    const leftRoom = makeRoom('!roomA:example.org', 'leave');
    const leftHook = renderHook(() => useRoomTriggers(leftRoom), {
      wrapper: makeWrapper(queryClient),
    });
    expect(leftHook.result.current.triggersReady).toBe(true);
    await act(async () => {
      await leftHook.result.current.refetch();
    });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('reports triggersReady false while pending, loading, or failed and true on empty success, no server, or unjoined', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const room = makeRoom(ROOM_ID);

    // Server resolution still pending with no URL yet.
    mocks.server = { apiUrl: undefined, pending: true };
    const { result, rerender } = renderHook(() => useRoomTriggers(room), {
      wrapper: makeWrapper(queryClient),
    });
    expect(result.current.triggersReady).toBe(false);

    // Unjoined rooms are immediately ready even while server resolution is pending.
    const unjoined = renderHook(() => useRoomTriggers(makeRoom(ROOM_ID, 'invite')), {
      wrapper: makeWrapper(queryClient),
    });
    expect(unjoined.result.current.triggersReady).toBe(true);

    // Settled with no MindRoom server.
    mocks.server = { apiUrl: undefined, pending: false };
    rerender();
    expect(result.current.triggersReady).toBe(true);

    // Settled with a server: false while loading, true after an empty client response.
    let resolveClient!: (response: Response) => void;
    mocks.send.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        resolveClient = resolve;
      })
    );
    mocks.server = { apiUrl: 'https://empty-ready.example.org', pending: false };
    rerender();
    expect(result.current.loading).toBe(true);
    expect(result.current.triggersReady).toBe(false);

    await act(async () => {
      resolveClient(new Response(JSON.stringify({ rooms: {} }), { status: 200 }));
    });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.triggers).toEqual([]);
    expect(result.current.triggersReady).toBe(true);

    // HTTP 500 on client endpoint resolves to null and never marks triggersReady.
    mocks.send.mockResolvedValueOnce(new Response(null, { status: 500 }));
    mocks.server = { apiUrl: 'https://http-fail-ready.example.org', pending: false };
    rerender();
    expect(result.current.triggersReady).toBe(false);
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.loading).toBe(false);
    expect(result.current.triggersReady).toBe(false);

    // Fallback room endpoint stays not ready while loading or failed, then ready on empty [].
    let resolveFallback!: (response: Response) => void;
    const legacyFailUrl = 'https://legacy-fail-ready.example.org';
    const roomPath = `/api/rooms/${encodeURIComponent(ROOM_ID)}/triggers`;
    mocks.send.mockImplementation(async (path) => {
      if (path === '/api/client/triggers') return new Response(null, { status: 404 });
      return new Promise<Response>((resolve) => {
        resolveFallback = resolve;
      });
    });
    mocks.server = { apiUrl: legacyFailUrl, pending: false };
    rerender();
    await waitFor(() => expect(mocks.send).toHaveBeenCalledWith(roomPath, expect.anything()));
    expect(result.current.loading).toBe(true);
    expect(result.current.triggersReady).toBe(false);

    await act(async () => {
      resolveFallback(new Response(null, { status: 500 }));
    });
    await waitFor(() => expect(result.current.loadFailed).toBe(true));
    expect(result.current.loading).toBe(false);
    expect(result.current.triggersReady).toBe(false);

    mocks.send.mockResolvedValueOnce(
      new Response(JSON.stringify({ triggers: [] }), { status: 200 })
    );
    await act(async () => {
      await result.current.refetch();
    });
    await waitFor(() => expect(result.current.triggersReady).toBe(true));
    expect(result.current.triggers).toEqual([]);
    expect(result.current.loadFailed).toBe(false);
  });
});

it('uses a shared Matrix list as a placeholder with a room-scoped mutation target', async () => {
  const { client, room } = makeLiveRoom();
  const agent = '@mindroom_helper:example.org';
  room.currentState.setStateEvents(
    [client.getSafeUserId(), agent].map(
      (sender) =>
        new MatrixEvent({
          type: 'm.room.member',
          room_id: room.roomId,
          state_key: sender,
          sender,
          content: { membership: 'join' },
        })
    )
  );
  const send = vi.fn(async (_path: string, init?: RequestInit) =>
    init?.method === 'PATCH'
      ? new Response(null, { status: 204 })
      : new Promise<Response>(() => undefined)
  );
  const transport = new MindroomTransport(matrixPeerKey(room.roomId), undefined, undefined, {
    send,
  });
  mocks.server = { apiUrl: undefined, pending: false, transport };
  const queryClient = new QueryClient();
  const { key } = matrixTriggerGroup(client, room.roomId, transport);
  const aggregateKey = matrixTriggersQueryKey(client, key);
  queryClient.setQueryData(aggregateKey, {
    rooms: { [room.roomId]: parseRoomTriggersResponse({ triggers: [makeRow('sidebar')] }) },
    agentUserId: agent,
  });
  const { result } = renderHook(() => useRoomTriggers(room), {
    wrapper: makeWrapper(queryClient, client),
  });
  expect(result.current.triggers[0]?.triggerId).toBe('sidebar');
  const path = `/api/rooms/${encodeURIComponent(room.roomId)}/triggers`;
  expect(send).toHaveBeenCalledWith(path, expect.anything());
  await act(async () => {
    void result.current.toggleTrigger('sidebar', false);
  });
  await waitFor(() => expect(queryClient.getQueryState(aggregateKey)?.isInvalidated).toBe(true));
  expect(send).toHaveBeenCalledWith(
    `${path}/sidebar`,
    expect.objectContaining({ method: 'PATCH', targetKey: matrixPeerKey(room.roomId, agent) })
  );
  transport.dispose();
});
