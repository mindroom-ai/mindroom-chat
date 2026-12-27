// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  ClientEvent,
  createClient,
  EventType,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { directMindroomTransport } from '../computer/mindroomTransport';
import { disposeMindroomTransports } from '../computer/mindroomTransportLifecycle';
import { useRoomMindroomServer } from '../computer/useRoomMindroomServer';
import { useAgentMindroomServer } from '../computer/useAgentMindroomServer';
import { matrixPeerKey, responseTargetKeys } from '../lib/mindroomHttp';
import { MatrixHttpDiscoveryError, MindroomServerError } from '../lib/mindroomRequestError';
import { MINDROOM_SERVER_EVENT } from '../computer/agentServer';
import { useOpenIdBinding } from '../computer/useAgentServers';
import { ClientConfigProvider, type ClientConfig } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { MINDROOM_ACTIVE_RUNS_EVENT } from '../matrix/protocol/activeRunsContract';
import { MINDROOM_ROUTER_STATE_EVENT } from '../matrix/protocol/routerBinding';
import { SOURCE_KIND_KEY } from '../matrix/protocol/triggerWake';
import {
  clientTriggersOptions,
  invalidateTriggerQueries,
  roomTriggersQueryKey,
  sidebarRoomTriggersQueryKey,
  useAllRoomTriggers,
  useTriggerInvalidation,
} from './useClientTriggers';
import { useRoomTriggers } from './useRoomTriggers';
import { triggerRowJson } from './useRoomTriggers.test.shared';

const send = vi.hoisted(() => vi.fn<(apiUrl: string, path: string) => Response>());
const probe = vi.hoisted(() => vi.fn<() => Promise<Response>>());
vi.mock('../computer/clientSessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../computer/clientSessions')>()),
  clientSessions: (_mx: unknown, apiUrl: string) => ({
    send: async (path: string) => send(apiUrl, path),
    probe,
    abortPendingSignIn: () => undefined,
  }),
}));
const matrixSend = vi.hoisted(() =>
  vi.fn<
    (
      roomId: string,
      path: string,
      init: import('../lib/mindroomHttp').MindroomRequestInit
    ) => Promise<Response>
  >()
);
const matrixHasPeer = vi.hoisted(() => vi.fn(() => false));
vi.mock('../matrix/lazyMatrixHttpCarrier', () => ({
  lazyMatrixHttpCarrier: (_mx: unknown, { roomId }: { roomId: string }) => ({
    get hasPeer() {
      return matrixHasPeer();
    },
    send: (path: string, init: import('../lib/mindroomHttp').MindroomRequestInit) =>
      matrixSend(roomId, path, init),
  }),
}));
const binding = vi.hoisted(() => ({ read: vi.fn<() => Promise<boolean>>() }));
vi.mock('../matrix/openidAudience', () => ({ readOpenIdBinding: binding.read }));

const primary = 'https://primary.example.org';
const secondary = 'https://secondary.example.org';
const viewer = '@alice:example.org';
const agent = '@mindroom_helper:example.org';
const config = { mindroom: { computers: { apiUrl: primary, trustedApiUrls: [secondary] } } };
const clients = new Set<ReturnType<typeof createClient>>();
const createMatrixClient = (userId = viewer) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId });
  clients.add(mx);
  return mx;
};
const makeRoom = (
  mx: ReturnType<typeof createMatrixClient>,
  id: string,
  url?: string,
  agentMembership: 'join' | 'leave' | null = 'join',
  matrix = false
) => {
  const room = new Room(id, mx, mx.getSafeUserId());
  room.updateMyMembership('join');
  // Keep lazy member loading disabled in the fixture as well as in the aggregate discovery.
  vi.spyOn(room, 'membersLoaded').mockReturnValue(true);
  vi.spyOn(room, 'loadMembersIfNeeded').mockResolvedValue(true);
  const state = (type: string, content: Record<string, unknown>) =>
    new MatrixEvent({
      type,
      room_id: id,
      state_key: agent,
      sender: agent,
      content,
    });
  room.currentState.setStateEvents([
    ...(agentMembership ? [state('m.room.member', { membership: agentMembership })] : []),
    ...(url || matrix
      ? [
          state(MINDROOM_SERVER_EVENT, {
            api_origin: url,
            ...(matrix ? { matrix_http: { v: 1 } } : {}),
          }),
        ]
      : []),
  ]);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.MyMembership, RoomStateEvent.Events, RoomEvent.Timeline]);
  return room;
};

const anchor = (room: Room, router = agent) => {
  const state = (type: string, state_key: string, content: object, sender = router) =>
    new MatrixEvent({ type, room_id: room.roomId, state_key, sender, content });
  room.currentState.setStateEvents([
    state(EventType.RoomCreate, '', { creator: router, room_version: '11' }),
    ...[room.myUserId, router].map((id) =>
      state(EventType.RoomMember, id, { membership: 'join' }, id)
    ),
    state(EventType.RoomPowerLevels, '', { users: { [router]: 100 } }),
    state(MINDROOM_ROUTER_STATE_EVENT, '', { user_id: router }),
  ]);
  return room;
};

const row = (room: Room, id: string) => [
  triggerRowJson({ target_room_id: room.roomId, trigger_id: id }),
];
const response = (rooms: Record<string, ReturnType<typeof row>>) =>
  new Response(JSON.stringify({ rooms }));
const matrixResponse = (
  roomId: string,
  rooms: Record<string, ReturnType<typeof row>>,
  router = agent
) => {
  const res = response(rooms);
  responseTargetKeys.set(res, matrixPeerKey(roomId, router));
  return res;
};
const makeWrapper = (
  queryClient: QueryClient,
  client: () => ReturnType<typeof createMatrixClient>,
  clientConfig: ClientConfig = config
) =>
  function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>
        <MatrixClientProvider value={client()}>
          <ClientConfigProvider value={clientConfig}>{children}</ClientConfigProvider>
        </MatrixClientProvider>
      </QueryClientProvider>
    );
  };

beforeEach(() => {
  send.mockReset();
  probe
    .mockReset()
    .mockImplementation(async () => Response.json({ status: 'ok', service: 'mindroom' }));
  matrixSend.mockReset();
  matrixHasPeer.mockReset().mockReturnValue(false);
  binding.read.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
  clients.forEach(disposeMindroomTransports);
  clients.clear();
  vi.useRealTimers();
});

it.each([
  ['reactive_trigger', false, true],
  ['external_trigger', true, true],
  ['silent_scheduled', false, false],
] as const)(
  '%s silent wake (encrypted: %s) sets invalidation to %s on both trigger queries',
  async (kind, encrypted, invalidates) => {
    vi.useFakeTimers();
    const mx = createMatrixClient();
    const room = makeRoom(mx, '!wake:example.org');
    const queryClient = new QueryClient();
    const keys = [
      clientTriggersOptions(mx, { key: primary } as never).queryKey,
      roomTriggersQueryKey(mx, primary, room.roomId),
    ];
    keys.forEach((key) => queryClient.setQueryData(key, []));
    const invalidation = () => keys.map((key) => queryClient.getQueryState(key)?.isInvalidated);
    renderHook(() => useTriggerInvalidation(mx, true), {
      wrapper: makeWrapper(queryClient, () => mx),
    });

    const silent = { 'io.mindroom.silent_scheduled': true };
    const clearEvent = {
      type: 'io.mindroom.scheduled.trigger',
      content: { ...silent, [SOURCE_KIND_KEY]: kind },
    };
    const wake = mx.getEventMapper({ decrypt: false })({
      event_id: '$wake',
      room_id: room.roomId,
      sender: agent,
      ...(encrypted
        ? {
            type: 'm.room.encrypted',
            content: { ...silent, algorithm: 'm.megolm.v1.aes-sha2', ciphertext: 'opaque' },
          }
        : clearEvent),
    });
    room.getUnfilteredTimelineSet().addLiveEvent(wake, { addToState: false });
    if (encrypted) {
      await vi.advanceTimersByTimeAsync(250);
      expect(invalidation()).toEqual([false, false]);
      await wake.attemptDecryption({ decryptEvent: async () => ({ clearEvent }) } as never);
    }
    await vi.advanceTimersByTimeAsync(250);
    expect(invalidation()).toEqual([invalidates, invalidates]);
  }
);

it('invalidates trigger queries when the first live delta clears a cached run', async () => {
  vi.useFakeTimers();
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!cached-run:example.org');
  vi.spyOn(mx, 'getSyncStateData').mockReturnValue({ fromCache: true });
  const runState = (id: string, threads: { thread_id: string }[]) =>
    new MatrixEvent({
      event_id: id,
      room_id: room.roomId,
      sender: agent,
      state_key: agent,
      type: MINDROOM_ACTIVE_RUNS_EVENT,
      origin_server_ts: Date.now(),
      content: { version: 1, updated_at: Date.now(), ttl_ms: 30_000, threads },
    });
  room.currentState.setStateEvents([runState('$cached', [{ thread_id: '$root' }])]);
  const queryClient = new QueryClient();
  const key = roomTriggersQueryKey(mx, primary, room.roomId);
  queryClient.setQueryData(key, []);
  renderHook(() => useTriggerInvalidation(mx, true), {
    wrapper: makeWrapper(queryClient, () => mx),
  });
  expect(queryClient.getQueryState(key)?.isInvalidated).toBe(false);

  // The SDK applies state from the delta before reporting its first live sync.
  room.currentState.setStateEvents([runState('$cleared', [])]);
  await vi.advanceTimersByTimeAsync(250);
  expect(queryClient.getQueryState(key)?.isInvalidated).toBe(true);
});

it('shares room-route requests, including for unloaded publishers but not for publishers who left', async () => {
  const mx = createMatrixClient();
  const a = makeRoom(mx, '!a:example.org');
  const b = makeRoom(mx, '!b:example.org', secondary, null);
  const c = makeRoom(mx, '!c:example.org', 'https://untrusted.example.org', null);
  const left = makeRoom(mx, '!left:example.org', secondary, 'leave');
  const wrapper = makeWrapper(new QueryClient(), () => mx);
  expect(b.getMember(agent)).toBeNull();
  let resolveBinding: (value: boolean) => void = () => undefined;
  binding.read.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveBinding = resolve;
    })
  );
  send.mockImplementation((url) =>
    response(
      url === primary
        ? {
            [a.roomId]: row(a, 'primary'),
            [b.roomId]: row(b, 'wrong'),
            [c.roomId]: row(c, 'deployment'),
            [left.roomId]: row(left, 'wrong'),
          }
        : {
            [a.roomId]: row(a, 'wrong'),
            [b.roomId]: row(b, 'secondary'),
            [left.roomId]: row(left, 'wrong'),
            '!unjoined:example.org': row(c, 'wrong'),
          }
    )
  );

  const all = renderHook(() => useAllRoomTriggers(true), { wrapper });
  const single = renderHook(() => useRoomTriggers(a), { wrapper });
  expect(send).not.toHaveBeenCalled();
  await act(async () => {
    resolveBinding(true);
  });
  await waitFor(() => expect(all.result.current.size).toBe(3));
  expect(send.mock.calls).toEqual(
    expect.arrayContaining([
      [primary, '/api/client/triggers'],
      [secondary, '/api/client/triggers'],
    ])
  );
  expect(send).toHaveBeenCalledTimes(2);
  expect(matrixSend).not.toHaveBeenCalled();
  expect(all.result.current.get(a.roomId)?.[0]?.triggerId).toBe('primary');
  expect(all.result.current.get(b.roomId)?.[0]?.triggerId).toBe('secondary');
  expect(all.result.current.get(c.roomId)?.[0]?.triggerId).toBe('deployment');
  expect(all.result.current.has(left.roomId)).toBe(false);
  expect(single.result.current.triggers).toBe(all.result.current.get(a.roomId));
  expect(b.loadMembersIfNeeded).not.toHaveBeenCalled();
  expect(c.loadMembersIfNeeded).not.toHaveBeenCalled();

  act(() => b.updateMyMembership('leave'));
  await waitFor(() => expect(all.result.current.has(b.roomId)).toBe(false));
});

it('routes an unloaded agent DM after an m.direct update', async () => {
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!dm:example.org', undefined, null);
  const wrapper = makeWrapper(new QueryClient(), () => mx);
  send.mockImplementation(() => response({ [room.roomId]: row(room, 'dm') }));
  const { result } = renderHook(() => useAllRoomTriggers(true), { wrapper });
  await act(async () => {});
  expect(send).not.toHaveBeenCalled();

  const direct = new MatrixEvent({ type: EventType.Direct, content: { [agent]: [room.roomId] } });
  act(() => {
    mx.store.storeAccountDataEvents([direct]);
    mx.emit(ClientEvent.AccountData, direct, undefined);
  });
  await waitFor(() => expect(result.current.get(room.roomId)?.[0]?.triggerId).toBe('dm'));
  expect(send.mock.calls).toEqual([[primary, '/api/client/triggers']]);
});

it('falls back from one failed direct list to independently attributed Matrix room reads', async () => {
  const mx = createMatrixClient();
  const a = makeRoom(mx, '!a:example.org', undefined, 'join', true);
  const b = makeRoom(mx, '!b:example.org', undefined, 'join', true);
  const transport = directMindroomTransport(mx, primary);
  const queryClient = new QueryClient();
  send.mockImplementation(() => {
    throw new MindroomServerError('Failed to fetch', 0);
  });
  matrixSend.mockImplementation(async (roomId, path) =>
    path === `/api/rooms/${encodeURIComponent(roomId)}/triggers` && roomId === a.roomId
      ? Response.json({ triggers: row(a, 'matrix') })
      : new Response(null, { status: 404 })
  );
  const { result } = renderHook(() => useAllRoomTriggers(true), {
    wrapper: makeWrapper(queryClient, () => mx),
  });
  await waitFor(() => expect(result.current.get(a.roomId)?.[0]?.triggerId).toBe('matrix'));
  expect(queryClient.getQueryState(clientTriggersOptions(mx, transport).queryKey)?.status).toBe(
    'error'
  );
  expect(send.mock.calls).toEqual([[primary, '/api/client/triggers']]);
  expect(
    matrixSend.mock.calls.map(([roomId, path, init]) => [roomId, path, init.background])
  ).toEqual([
    [a.roomId, '/api/rooms/!a%3Aexample.org/triggers', true],
    [b.roomId, '/api/rooms/!b%3Aexample.org/triggers', true],
  ]);
  expect(result.current.has(b.roomId)).toBe(false);
});

it('starts no routes for an empty scope and watches only the requested Matrix rooms', async () => {
  const mx = createMatrixClient();
  const live = makeRoom(mx, '!live:example.org', undefined, 'join', true);
  makeRoom(mx, '!no-entries:example.org', undefined, 'join', true);
  matrixSend.mockImplementation(async () => Response.json({ triggers: row(live, 'matrix') }));
  const { result, rerender } = renderHook(({ rooms }) => useAllRoomTriggers(true, rooms), {
    initialProps: { rooms: [] as string[] },
    wrapper: makeWrapper(new QueryClient(), () => mx, {}),
  });
  expect(result.current.size).toBe(0);
  expect(binding.read).not.toHaveBeenCalled();
  expect(matrixSend).not.toHaveBeenCalled();
  rerender({ rooms: [live.roomId] });
  await waitFor(() => expect(result.current.get(live.roomId)?.[0]?.triggerId).toBe('matrix'));
  expect(send).not.toHaveBeenCalled();
  expect(matrixSend.mock.calls.map(([roomId]) => roomId)).toEqual([live.roomId]);
});

it('uses an unadvertised Matrix route only after the configured direct origin fails', async () => {
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!unpublished:example.org');
  const wrapper = makeWrapper(new QueryClient(), () => mx);
  const { result } = renderHook(
    () => [
      useRoomMindroomServer(mx, room.roomId),
      useAgentMindroomServer(mx, room.roomId, agent, { trust: 'room' }),
    ],
    { wrapper }
  );
  await waitFor(() =>
    expect(result.current.every((state) => !state.pending && !!state.transport)).toBe(true)
  );
  const path = `/api/rooms/${encodeURIComponent(room.roomId)}/agents/${encodeURIComponent(agent)}/profile`;
  const routes = result.current.map(({ transport }) => transport!);
  expect(routes.every(({ directOrigin }) => directOrigin === primary)).toBe(true);
  send.mockImplementation(() => Response.json({ route: 'direct' }));
  for (const route of routes)
    await expect(route.request(path)).resolves.toEqual({ route: 'direct' });
  expect(matrixSend).not.toHaveBeenCalled();

  send.mockImplementation(() => {
    throw new MindroomServerError('Network offline', 0);
  });
  matrixSend.mockImplementation(async () => Response.json({ route: 'matrix' }));
  for (const route of routes)
    await expect(route.request(path)).resolves.toEqual({ route: 'matrix' });
  expect(matrixSend).toHaveBeenCalledTimes(2);
});

it('replaces stale direct rows with Matrix room rows in both trigger views', async () => {
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!roaming:example.org', primary, 'join', true);
  const queryClient = new QueryClient();
  const wrapper = makeWrapper(queryClient, () => mx);
  send.mockImplementation(() => response({ [room.roomId]: row(room, 'lan') }));
  const sidebar = renderHook(() => useAllRoomTriggers(true), { wrapper });
  const dialog = renderHook(() => useRoomTriggers(room), { wrapper });
  const shown = () => [
    sidebar.result.current.get(room.roomId)?.[0]?.triggerId,
    dialog.result.current.triggers[0]?.triggerId,
  ];
  await waitFor(() => expect(shown()).toEqual(['lan', 'lan']));
  expect(send).toHaveBeenCalledTimes(1);
  expect(matrixSend).not.toHaveBeenCalled();

  // TanStack keeps the last successful direct data when the refetch fails.
  send.mockImplementation(() => {
    throw new MindroomServerError('Network offline', 0);
  });
  const targetKey = matrixPeerKey(room.roomId, agent);
  matrixSend.mockImplementation(async (_roomId, _path, init) => {
    if (init.method === 'PATCH' || init.method === 'DELETE')
      return new Response(null, { status: 204 });
    const res = Response.json({ triggers: row(room, 'matrix') });
    responseTargetKeys.set(res, targetKey);
    return res;
  });
  await act(async () => {
    await dialog.result.current.refetch();
  });
  await waitFor(() => expect(shown()).toEqual(['matrix', 'matrix']));
  expect(matrixSend).toHaveBeenCalledTimes(2);
  for (const [, , init] of matrixSend.mock.calls)
    expect(init.carrier).toBe(init.background ? 'matrix' : undefined);
  expect(
    queryClient.getQueryData(
      clientTriggersOptions(mx, directMindroomTransport(mx, primary)).queryKey
    )
  ).toMatchObject({
    [room.roomId]: [expect.objectContaining({ triggerId: 'lan' })],
  });

  await act(async () => {
    await dialog.result.current.toggleTrigger('matrix', false);
    await dialog.result.current.deleteTrigger('matrix');
  });
  const mutationPath = `/api/rooms/${encodeURIComponent(room.roomId)}/triggers/matrix`;
  expect(matrixSend.mock.calls.filter(([, , init]) => init.method)).toEqual([
    [room.roomId, mutationPath, expect.objectContaining({ method: 'PATCH', targetKey })],
    [room.roomId, mutationPath, expect.objectContaining({ method: 'DELETE', targetKey })],
  ]);
  expect(
    send.mock.calls.map(([, path]) => path).filter((path) => path !== '/api/client/triggers')
  ).toEqual([]);

  send.mockImplementation(() => response({ [room.roomId]: row(room, 'restored') }));
  await directMindroomTransport(mx, primary)?.send('/api/client/triggers');
  await act(async () => {
    await invalidateTriggerQueries(queryClient, mx);
  });
  await waitFor(() => expect(shown()).toEqual(['restored', 'restored']));
});

it('opens and refetches a cold room without joining its queued sidebar discovery', async () => {
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!cold:example.org');
  const queryClient = new QueryClient();
  const wrapper = makeWrapper(queryClient, () => mx, {});
  matrixSend.mockImplementation(async (_roomId, _path, init) =>
    init.background
      ? new Promise<Response>(() => undefined)
      : Response.json({ triggers: row(room, 'interactive') })
  );
  renderHook(() => useAllRoomTriggers(true), { wrapper });
  await waitFor(() => expect(matrixSend).toHaveBeenCalledTimes(1));

  const { result } = renderHook(() => useRoomTriggers(room), { wrapper });
  await waitFor(() => expect(result.current.triggers[0]?.triggerId).toBe('interactive'));
  await act(async () => {
    await result.current.refetch();
  });
  expect(matrixSend.mock.calls.map(([, , init]) => !!init.background)).toEqual([
    true,
    false,
    false,
  ]);
  const sidebarKey = sidebarRoomTriggersQueryKey(
    mx,
    `matrix-peer:${encodeURIComponent(room.roomId)}`,
    room.roomId
  );
  expect(queryClient.getQueryState(sidebarKey)?.fetchStatus).toBe('fetching');
});

it('finishes a trigger toggle while its first sidebar read is still queued', async () => {
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!cold:example.org');
  const queryClient = new QueryClient();
  const wrapper = makeWrapper(queryClient, () => mx, {});
  let enabled = true;
  const list = () => Response.json({ triggers: [{ ...row(room, 'toggle')[0], enabled }] });
  let finishSidebar!: (response: Response) => void;
  const queued = new Promise<Response>((resolve) => {
    finishSidebar = resolve;
  });
  matrixSend.mockImplementation(async (_roomId, _path, init) => {
    if (init.background) return queued;
    if (init.method === 'PATCH') {
      expect(JSON.parse(String(init.body))).toEqual({ enabled: false });
      enabled = false;
      return new Response(null, { status: 204 });
    }
    return list();
  });
  const sidebar = renderHook(() => useAllRoomTriggers(true), { wrapper });
  await waitFor(() => expect(matrixSend).toHaveBeenCalledTimes(1));
  const { result } = renderHook(() => useRoomTriggers(room), { wrapper });
  await waitFor(() => expect(result.current.triggers[0]?.enabled).toBe(true));

  const completed = vi.fn();
  let toggling!: Promise<void>;
  await act(async () => {
    toggling = result.current.toggleTrigger('toggle', false).then(completed);
  });
  try {
    await waitFor(() => expect(result.current.triggers[0]?.enabled).toBe(false));
    expect(completed).toHaveBeenCalledTimes(1);
    expect(sidebar.result.current.has(room.roomId)).toBe(false);
  } finally {
    await act(async () => {
      finishSidebar(list());
      await toggling;
    });
  }
  await waitFor(() => expect(sidebar.result.current.get(room.roomId)?.[0]?.enabled).toBe(false));
});

it('keeps cached rows while paused without fetching or sharing them with another client', async () => {
  const queryClient = new QueryClient();
  let mx = createMatrixClient();
  const a = makeRoom(mx, '!a:example.org');
  const wrapper = makeWrapper(queryClient, () => mx);
  send.mockImplementation(() => response({ [a.roomId]: row(a, 'original') }));
  const all = renderHook(({ enabled }) => useAllRoomTriggers(enabled), {
    wrapper,
    initialProps: { enabled: false },
  });
  expect(all.result.current.size).toBe(0);
  expect(binding.read).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  all.rerender({ enabled: true });
  await waitFor(() => expect(all.result.current.get(a.roomId)?.[0]?.triggerId).toBe('original'));
  const loaded = all.result.current.get(a.roomId);
  all.rerender({ enabled: false });
  expect(all.result.current.get(a.roomId)).toBe(loaded);
  await act(async () => {
    await invalidateTriggerQueries(queryClient, mx);
  });
  expect(send).toHaveBeenCalledTimes(1);

  mx = createMatrixClient('@bob:example.org');
  makeRoom(mx, a.roomId);
  const probe = renderHook(() => useOpenIdBinding(), { wrapper });
  await waitFor(() => expect(probe.result.current).toBe(true));
  probe.unmount();
  send.mockImplementation(() => response({ [a.roomId]: row(a, 'new-account') }));
  all.rerender({ enabled: false });
  expect(all.result.current.size).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
  all.rerender({ enabled: true });
  await waitFor(() => expect(all.result.current.get(a.roomId)?.[0]?.triggerId).toBe('new-account'));
});

it('skips a backed-off aggregate only where there are Matrix fallback rooms', async () => {
  matrixHasPeer.mockReturnValue(true);
  const mx = createMatrixClient();
  const fallback = makeRoom(mx, '!has-matrix:example.org', primary, 'join', true);
  const directOnly = makeRoom(mx, '!direct-only:example.org', secondary, null);
  send.mockImplementation(() => {
    throw new MindroomServerError('Offline', 0);
  });
  for (const origin of [primary, secondary])
    await expect(
      directMindroomTransport(mx, origin)?.send('/api/client/triggers')
    ).rejects.toMatchObject({ status: 0 });
  send.mockClear();
  send.mockImplementation((origin) => {
    if (origin === primary) throw new Error('Aggregate should not be called on the dead origin');
    return response({ [directOnly.roomId]: row(directOnly, 'direct') });
  });
  matrixSend.mockResolvedValue(Response.json({ triggers: row(fallback, 'matrix') }));
  const { result } = renderHook(() => useAllRoomTriggers(true), {
    wrapper: makeWrapper(new QueryClient(), () => mx),
  });
  await waitFor(() => {
    expect(result.current.get(fallback.roomId)?.[0]?.triggerId).toBe('matrix');
    expect(result.current.get(directOnly.roomId)?.[0]?.triggerId).toBe('direct');
  });
  expect(send.mock.calls).toEqual([[secondary, '/api/client/triggers']]);
  expect(matrixSend).toHaveBeenCalledExactlyOnceWith(
    fallback.roomId,
    expect.any(String),
    expect.objectContaining({ carrier: 'matrix' })
  );
});

it('shares the backed-off aggregate between scoped and global watches when a room needs direct', async () => {
  matrixHasPeer.mockReturnValue(true);
  const mx = createMatrixClient();
  const hybrid = makeRoom(mx, '!has-matrix:example.org', primary, 'join', true);
  const directOnly = makeRoom(mx, '!direct-only:example.org', primary, null);
  send.mockImplementationOnce(() => {
    throw new MindroomServerError('Offline', 0);
  });
  await expect(
    directMindroomTransport(mx, primary)?.send('/api/client/triggers')
  ).rejects.toMatchObject({ status: 0 });
  send.mockClear();
  send.mockReturnValueOnce(
    response({
      [directOnly.roomId]: row(directOnly, 'direct'),
      [hybrid.roomId]: row(hybrid, 'aggregate'),
    })
  );
  matrixSend.mockResolvedValue(Response.json({ triggers: row(hybrid, 'matrix') }));
  const liveRoomIds = [hybrid.roomId];
  const { result } = renderHook(
    () => ({ live: useAllRoomTriggers(true, liveRoomIds), all: useAllRoomTriggers(true) }),
    { wrapper: makeWrapper(new QueryClient(), () => mx) }
  );

  await waitFor(() => {
    expect(result.current.all.get(directOnly.roomId)?.[0]?.triggerId).toBe('direct');
    expect(result.current.all.get(hybrid.roomId)?.[0]?.triggerId).toBe('aggregate');
    expect(result.current.live.get(hybrid.roomId)?.[0]?.triggerId).toBe('aggregate');
  });
  expect(result.current.live.has(directOnly.roomId)).toBe(false);
  expect(send).toHaveBeenCalledExactlyOnceWith(primary, '/api/client/triggers');
  expect(matrixSend).not.toHaveBeenCalled();
});

it('reloads triggers when the reconnect refetch listener was registered first', async ({
  onTestFinished,
}) => {
  const queryClient = new QueryClient();
  // A browser event can run QueryClient's refetch microtask before invoking the next listener.
  // Start the cache refetch synchronously to model that timing under dispatchEvent.
  const refetch = () => queryClient.getQueryCache().onOnline();
  window.addEventListener('online', refetch);
  onTestFinished(() => window.removeEventListener('online', refetch));
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!room:example.org', primary, 'join', true);
  send.mockImplementationOnce(() => {
    throw new MindroomServerError('Offline', 0);
  });
  matrixSend.mockRejectedValue(new MatrixHttpDiscoveryError());
  matrixHasPeer.mockReturnValue(true);
  const { result } = renderHook(() => useAllRoomTriggers(true), {
    wrapper: makeWrapper(queryClient, () => mx),
  });
  await waitFor(() => expect(matrixSend).toHaveBeenCalledOnce());
  expect(result.current.size).toBe(0);

  let recover!: (response: Response) => void;
  probe.mockReturnValueOnce(
    new Promise((resolve) => {
      recover = resolve;
    })
  );
  send.mockReturnValueOnce(response({ [room.roomId]: row(room, 'recovered') }));
  await act(async () => {
    window.dispatchEvent(new Event('online'));
  });
  expect(probe).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();

  await act(async () => recover(Response.json({ status: 'ok', service: 'mindroom' })));
  await waitFor(() => expect(result.current.get(room.roomId)?.[0]?.triggerId).toBe('recovered'));
});

it('reloads the trigger aggregate during cooldown when no Matrix peer is known', async () => {
  const mx = createMatrixClient();
  const room = makeRoom(mx, '!room:example.org', primary, 'join', true);
  const queryClient = new QueryClient();
  send.mockImplementationOnce(() => {
    throw new MindroomServerError('Offline', 0);
  });
  matrixSend.mockRejectedValue(new MatrixHttpDiscoveryError());
  const { result } = renderHook(() => useAllRoomTriggers(true), {
    wrapper: makeWrapper(queryClient, () => mx),
  });
  await waitFor(() => expect(matrixSend).toHaveBeenCalledOnce());
  send.mockReturnValueOnce(response({ [room.roomId]: row(room, 'recovered') }));
  await act(async () => queryClient.getQueryCache().onFocus());
  await waitFor(() => expect(result.current.get(room.roomId)?.[0]?.triggerId).toBe('recovered'));
  expect(probe).not.toHaveBeenCalled();
});

it('shares a pinned list across watches without mixing router installations', async () => {
  const mx = createMatrixClient();
  const rooms = Array.from({ length: 18 }, (_, i) => anchor(makeRoom(mx, `!a${i}:example.org`)));
  const other = '@mindroom_other:example.org';
  const b = anchor(makeRoom(mx, '!b:example.org'), other);
  const id = rooms[0]!.roomId;
  const scoped = [id];
  const first = Object.fromEntries([...rooms, b].map((room) => [room.roomId, row(room, 'first')]));
  matrixSend.mockImplementation(async (id) =>
    id === b.roomId
      ? matrixResponse(id, { [id]: row(b, 'other') }, other)
      : matrixResponse(id, first)
  );
  const { result } = renderHook(
    () => [useAllRoomTriggers(true, scoped), useAllRoomTriggers(true)],
    {
      wrapper: makeWrapper(new QueryClient(), () => mx, {}),
    }
  );
  await waitFor(() => expect(result.current.map((rows) => rows.size)).toEqual([1, 19]));
  expect(result.current[1]?.get(b.roomId)?.[0]?.triggerId).toBe('other');
  expect(matrixSend).toHaveBeenCalledTimes(2);
  expect(matrixSend).toHaveBeenNthCalledWith(
    1,
    id,
    '/api/client/triggers',
    expect.objectContaining({ background: true, targetKey: matrixPeerKey(id, agent) })
  );
});

it.each([404, 503, 200])(
  'falls back on unsupported, failed, or unauthenticated lists (%s)',
  async (status) => {
    const mx = createMatrixClient();
    const a = anchor(makeRoom(mx, '!a:example.org'));
    const b = anchor(makeRoom(mx, '!b:example.org'));
    matrixSend.mockImplementation(async (id, path) => {
      if (path !== '/api/client/triggers')
        return Response.json({ triggers: row(id === a.roomId ? a : b, 'local') });
      const res = Response.json({ rooms: { [id]: row(a, 'foreign') } }, { status });
      responseTargetKeys.set(
        res,
        matrixPeerKey(id, status === 200 ? '@mindroom_other:example.org' : agent)
      );
      return res;
    });
    const { result } = renderHook(() => useAllRoomTriggers(true), {
      wrapper: makeWrapper(new QueryClient(), () => mx, {}),
    });
    await waitFor(() => expect(result.current.size).toBe(2));
    expect(result.current.get(a.roomId)?.[0]?.triggerId).toBe('local');
    expect(matrixSend).toHaveBeenCalledTimes(3);
  }
);

it('uses per-room reads only for rooms omitted from a successful router list', async () => {
  const mx = createMatrixClient();
  const listed = anchor(makeRoom(mx, '!listed:example.org'));
  const empty = anchor(makeRoom(mx, '!empty:example.org'));
  const omitted = anchor(makeRoom(mx, '!omitted:example.org'));
  matrixSend.mockImplementation(async (id, path) =>
    path === '/api/client/triggers'
      ? matrixResponse(id, { [listed.roomId]: row(listed, 'listed'), [empty.roomId]: [] })
      : Response.json({ triggers: row(omitted, 'local') })
  );
  const { result } = renderHook(() => useAllRoomTriggers(true), {
    wrapper: makeWrapper(new QueryClient(), () => mx, {}),
  });
  await waitFor(() => expect(result.current.get(omitted.roomId)?.[0]?.triggerId).toBe('local'));
  expect(result.current.get(listed.roomId)?.[0]?.triggerId).toBe('listed');
  expect(result.current.has(empty.roomId)).toBe(false);
  expect(matrixSend.mock.calls.map(([id, path]) => [id, path])).toEqual([
    [listed.roomId, '/api/client/triggers'],
    [omitted.roomId, `/api/rooms/${encodeURIComponent(omitted.roomId)}/triggers`],
  ]);
});

it.each(['network error', 'HTTP error'] as const)(
  'retains router rows across a failed refetch (%s) until a room read replaces them',
  async (failure) => {
    const mx = createMatrixClient();
    const room = anchor(makeRoom(mx, '!room:example.org'));
    const queryClient = new QueryClient();
    const roomKey = sidebarRoomTriggersQueryKey(mx, matrixPeerKey(room.roomId), room.roomId);
    // A fallback from an earlier list that omitted the room.
    queryClient.setQueryData(roomKey, { rows: [] }, { updatedAt: 1 });
    matrixSend.mockImplementation(async () =>
      matrixResponse(room.roomId, { [room.roomId]: row(room, 'listed') })
    );
    const { result } = renderHook(() => useAllRoomTriggers(true), {
      wrapper: makeWrapper(queryClient, () => mx, {}),
    });
    const shown = () => result.current.get(room.roomId)?.[0]?.triggerId;
    await waitFor(() => expect(shown()).toBe('listed'));
    expect(matrixSend).toHaveBeenCalledOnce();

    matrixSend.mockImplementation(async (id, path) => {
      if (path === '/api/client/triggers' && failure === 'HTTP error') {
        const res = new Response(null, { status: 503 });
        responseTargetKeys.set(res, matrixPeerKey(id, agent));
        return res;
      }
      throw new MindroomServerError('Offline', 0);
    });
    await act(() => invalidateTriggerQueries(queryClient, mx));
    await waitFor(() => expect(queryClient.getQueryState(roomKey)?.status).toBe('error'));
    expect(matrixSend).toHaveBeenCalledTimes(3);
    expect(shown()).toBe('listed');

    matrixSend.mockImplementation(async (_id, path) => {
      if (path !== '/api/client/triggers') return Response.json({ triggers: [] });
      throw new MindroomServerError('Offline', 0);
    });
    await act(() => invalidateTriggerQueries(queryClient, mx));
    await waitFor(() => expect(shown()).toBeUndefined());
  }
);

it('shows the bound Matrix router list in the dialog while its foreground read is pending', async () => {
  const mx = createMatrixClient();
  const carrier = anchor(makeRoom(mx, '!carrier:example.org'));
  const room = anchor(makeRoom(mx, '!destination:example.org'));
  const queryClient = new QueryClient();
  const wrapper = makeWrapper(queryClient, () => mx, {});
  const roomKey = sidebarRoomTriggersQueryKey(mx, matrixPeerKey(room.roomId), room.roomId);
  queryClient.setQueryData(roomKey, { rows: [] }, { updatedAt: 1 });
  const list = { [carrier.roomId]: [], [room.roomId]: row(room, 'listed') };
  matrixSend.mockImplementation(async (_id, path) =>
    path === '/api/client/triggers'
      ? matrixResponse(carrier.roomId, list)
      : new Promise<Response>(() => undefined)
  );
  const sidebar = renderHook(() => useAllRoomTriggers(true), { wrapper });
  await waitFor(() => expect(sidebar.result.current.get(room.roomId)).toHaveLength(1));

  const { result } = renderHook(() => useRoomTriggers(room), { wrapper });
  expect(result.current.triggers[0]?.triggerId).toBe('listed');
  expect(result.current.triggersFetching).toBe(true);
  expect(matrixSend.mock.calls.map(([id, path]) => [id, path])).toEqual([
    [carrier.roomId, '/api/client/triggers'],
    [room.roomId, `/api/rooms/${encodeURIComponent(room.roomId)}/triggers`],
  ]);

  // The foreground read is still pending; rebinding must stop the old list from filling it.
  act(() => {
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: MINDROOM_ROUTER_STATE_EVENT,
        room_id: room.roomId,
        state_key: '',
        sender: agent,
        content: {},
      }),
    ]);
  });
  await waitFor(() => expect(result.current.triggers).toEqual([]));
});

it('refreshes the router list in the sidebar after disabling, enabling, and deleting', async () => {
  const mx = createMatrixClient();
  const room = anchor(makeRoom(mx, '!room:example.org'));
  let rows = row(room, 'trigger');
  matrixSend.mockImplementation(async (id, path, init) => {
    if (init.method === 'PATCH')
      rows = rows.map((value) => ({ ...value, enabled: init.body === '{"enabled":true}' }));
    if (init.method === 'DELETE') rows = [];
    if (init.method) return new Response(null, { status: 204 });
    if (path === '/api/client/triggers') return matrixResponse(id, { [id]: rows });
    const res = Response.json({ triggers: rows });
    responseTargetKeys.set(res, matrixPeerKey(id, agent));
    return res;
  });
  const { result } = renderHook(
    () => ({ sidebar: useAllRoomTriggers(true), dialog: useRoomTriggers(room) }),
    {
      wrapper: makeWrapper(new QueryClient(), () => mx, {}),
    }
  );
  const enabled = () => result.current.sidebar.get(room.roomId)?.[0]?.enabled;
  await waitFor(() => expect(result.current.dialog.triggers).toHaveLength(1));
  for (const value of [false, true]) {
    await act(() => result.current.dialog.toggleTrigger('trigger', value));
    await waitFor(() => expect(enabled()).toBe(value));
  }
  await act(() => result.current.dialog.deleteTrigger('trigger'));
  await waitFor(() => expect(enabled()).toBeUndefined());
});
