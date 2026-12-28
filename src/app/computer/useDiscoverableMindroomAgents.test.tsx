// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room, RoomEvent, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MINDROOM_SERVER_EVENT } from './agentServer';
import {
  PersonalCodexAvailability,
  usePersonalCodexAvailability,
} from './PersonalCodexAvailability';
import { getComputerServicePreferenceAtom } from './computerServiceSettings';
import { directMindroomTransport, MindroomTransport, mindroomTransport } from './mindroomTransport';
import { disposeMindroomTransports } from './mindroomTransportLifecycle';
import { matrixInstallation } from './useRoomMindroomServer';
import { ClientConfigProvider, type ClientConfig } from '../config/useClientConfig';
import { matrixPeerKey, responseTargetKeys, type MindroomRequestInit } from '../lib/mindroomHttp';
import { MatrixHttpDiscoveryError, MindroomServerError } from '../lib/mindroomRequestError';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { P4_RESPONSE } from '../matrix/matrixHttp.testFixtures';
import { MatrixHttpCarrier } from '../matrix/matrixHttpTransport';
import { agent, setup as setupMatrixHttp } from '../matrix/matrixHttpTransport.testHarness';
import { readOpenIdBinding } from '../matrix/openidAudience';
import {
  MINDROOM_ACCOUNTS_STATE_EVENT,
  MINDROOM_ROUTER_STATE_EVENT,
} from '../matrix/protocol/routerBinding';
import {
  getAgentTrustVersion,
  isTrustedMindroomAgent,
  publishKnownMindroomAgents,
  registerTrustClient,
} from '../matrix/protocol/agentTrustStore';
import {
  DiscoverableMindroomAgentsFeature,
  useDiscoverableMindroomAgents,
  useKnownMindroomAgents,
} from './useDiscoverableMindroomAgents';

const VIEWER = '@alice:example.org';
const HELPER = '@helper:example.org';
const TEAM = '@support:example.org';
const DEPLOYMENT = 'https://deployment.example.org';
const PERSONAL = 'https://personal.example.org';
const PUBLISHED = 'https://published.example.org';
const OTHER_AGENT = '@mindroom_other:example.org';
const PATH = '/api/client/agents';
const send = vi.hoisted(() =>
  vi.fn<(origin: string, path: string, init: MindroomRequestInit) => Promise<Response>>()
);
const probe = vi.hoisted(() => vi.fn<() => Promise<Response>>());
vi.mock('./clientSessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./clientSessions')>()),
  clientSessions: (_mx: MatrixClient, origin: string) => ({
    send: (path: string, init: MindroomRequestInit) => send(origin, path, init),
    probe,
    abortPendingSignIn: () => undefined,
  }),
}));
vi.mock('../matrix/openidAudience', () => ({ readOpenIdBinding: vi.fn() }));

const agents = (userId = HELPER) => ({ agents: [{ user_id: userId, kind: 'agent' }] });
const deferredResponse = () => {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((resolveResponse) => {
    resolve = resolveResponse;
  });
  return { promise, resolve };
};
const clients = new Set<MatrixClient>();
let queryClient: QueryClient;
const client = () =>
  createClient({ baseUrl: 'https://example.org', userId: VIEWER, accessToken: 'test' });
const addRoom = (mx: MatrixClient, name: string, carrier?: string, origin?: string) => {
  const room = new Room(`!${name}:example.org`, mx, VIEWER);
  const event = (type: string, sender: string, content: Record<string, unknown>) =>
    new MatrixEvent({ type, state_key: sender, sender, content, room_id: room.roomId });
  room.currentState.setStateEvents([
    ...[VIEWER, ...(carrier ? [carrier] : [])].map((id) =>
      event('m.room.member', id, { membership: 'join' })
    ),
    ...(carrier && origin ? [event(MINDROOM_SERVER_EVENT, carrier, { api_origin: origin })] : []),
  ]);
  room.updateMyMembership('join');
  vi.spyOn(room, 'membersLoaded').mockReturnValue(true);
  vi.spyOn(room, 'loadMembersIfNeeded').mockResolvedValue(true);
  mx.store.storeRoom(room);
  return room;
};

const addPeers = (room: Room, ...peers: string[]) =>
  room.currentState.setStateEvents(
    peers.map(
      (sender) =>
        new MatrixEvent({
          room_id: room.roomId,
          type: 'm.room.member',
          sender,
          state_key: sender,
          content: { membership: 'join' },
        })
    )
  );

const bindRouter = (room: Room, router: string, accounts?: string[]) => {
  const event = (type: string, content: Record<string, unknown>, stateKey = '') =>
    new MatrixEvent({ room_id: room.roomId, state_key: stateKey, sender: router, type, content });
  room.currentState.setStateEvents([
    event('m.room.create', { room_version: '11' }),
    event('m.room.power_levels', { users: { [router]: 100 } }),
    event(MINDROOM_ROUTER_STATE_EVENT, { user_id: router }),
    ...(accounts ? [event(MINDROOM_ACCOUNTS_STATE_EVENT, { accounts }, router)] : []),
  ]);
};

const wrapperFor = (
  mx: MatrixClient,
  computers?: NonNullable<ClientConfig['mindroom']>['computers'],
  preference: string | null = null
) => {
  clients.add(mx);
  const store = createStore();
  store.set(getComputerServicePreferenceAtom(VIEWER), preference);
  const config: ClientConfig = { mindroom: { computers } };
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <Provider store={store}>
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={config}>{children}</ClientConfigProvider>
        </MatrixClientProvider>
      </Provider>
    </QueryClientProvider>
  );
};

const mount = (
  mx: MatrixClient,
  room: Room | undefined,
  computers?: NonNullable<ClientConfig['mindroom']>['computers'],
  preference?: string | null
) =>
  renderHook(useDiscoverableMindroomAgents, {
    initialProps: room,
    wrapper: wrapperFor(mx, computers, preference),
  });

beforeEach(() => {
  queryClient = new QueryClient();
  vi.mocked(readOpenIdBinding).mockClear().mockResolvedValue(true);
  send.mockReset().mockImplementation(async () => Response.json(agents()));
  probe
    .mockReset()
    .mockImplementation(async () => Response.json({ status: 'ok', service: 'mindroom' }));
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  clients.forEach(disposeMindroomTransports);
  clients.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
  localStorage.clear();
});

it('updates the invite roster when discovery publishes a prefix agent outside joined rooms', () => {
  const mx = client();
  const dispose = registerTrustClient(mx);
  try {
    const { result } = renderHook(() => useKnownMindroomAgents(), { wrapper: wrapperFor(mx) });
    const trustVersion = getAgentTrustVersion();
    expect(result.current.size).toBe(0);

    act(() => publishKnownMindroomAgents(mx, new Set([OTHER_AGENT])));
    expect(result.current).toEqual(new Set([OTHER_AGENT]));
    expect(getAgentTrustVersion()).toBe(trustVersion);

    act(dispose);
    expect(result.current.size).toBe(0);
  } finally {
    dispose();
  }
});

it('refreshes and revokes discovery trust without remounting or changing focus', async () => {
  vi.useFakeTimers();
  const mx = client();
  const dispose = registerTrustClient(mx);
  try {
    mount(mx, undefined, { apiUrl: DEPLOYMENT });
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(true);
    send.mockImplementation(async () => Response.json(agents(TEAM)));
    await act(async () => vi.advanceTimersByTimeAsync(30_010));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(false);
    expect(isTrustedMindroomAgent(TEAM, VIEWER)).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
  }
});

it.each([401, 403])('withdraws only the roster that returns a final %s', async (status) => {
  vi.useFakeTimers();
  const mx = client();
  const dispose = registerTrustClient(mx);
  const shared = '@shared:example.org';
  const roster = (ids: string[]) =>
    Response.json({ agents: ids.map((user_id) => ({ user_id, kind: 'agent' })) });
  try {
    send.mockImplementation(async (origin) =>
      roster(origin === DEPLOYMENT ? [HELPER, shared] : [TEAM, shared])
    );
    const { result } = mount(mx, undefined, { apiUrl: DEPLOYMENT }, PERSONAL);
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(result.current).toEqual(new Set([HELPER, TEAM, shared]));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(true);

    send.mockImplementation(async (origin) =>
      origin === DEPLOYMENT ? new Response(null, { status }) : roster([TEAM, shared])
    );
    await act(async () => vi.advanceTimersByTimeAsync(30_010));
    expect(result.current).toEqual(new Set([TEAM, shared]));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(false);
    expect(isTrustedMindroomAgent(shared, VIEWER)).toBe(true);
  } finally {
    dispose();
  }
});

it('retries a failed shell discovery when Invite opens', async () => {
  const mx = client();
  const dispose = registerTrustClient(mx);
  try {
    send.mockImplementationOnce(async () => new Response(null, { status: 503 }));
    mount(mx, undefined, { apiUrl: DEPLOYMENT });
    await waitFor(() =>
      expect(
        queryClient
          .getQueryCache()
          .find({ queryKey: ['discoverable-mindroom-agents'], exact: false })?.state.status
      ).toBe('error')
    );
    expect(send).toHaveBeenCalledTimes(1);
    const { result } = renderHook(useKnownMindroomAgents, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
        </QueryClientProvider>
      ),
    });
    await waitFor(() => expect(result.current.has(HELPER)).toBe(true));
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    dispose();
  }
});

it('always probes the foreground room Matrix carrier even when direct HTTP answers', async () => {
  const mx = client();
  const apiUrl = 'https://api.example.org';
  const room = addRoom(mx, 'room', agent, apiUrl);
  addRoom(mx, 'same-deployment', agent, apiUrl);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockImplementation(async () => Response.json(agents(TEAM)));
  const { result } = mount(mx, room, { apiUrl, trustedApiUrls: [apiUrl] });
  await waitFor(() => expect(result.current).toEqual(new Set([HELPER, TEAM])));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    apiUrl,
    PATH,
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  );
  expect(matrixSend).toHaveBeenCalledExactlyOnceWith(
    PATH,
    expect.objectContaining({ carrier: 'matrix', background: false })
  );
  expect(matrixSend.mock.calls[0]?.[1]).toMatchObject({
    directTimeoutMs: 8_000,
    timeoutMs: 30_000,
  });
  expect(matrixSend.mock.contexts[0]).toMatchObject({ target: { roomId: room.roomId } });
});

it.each([false, true])(
  'promotes an in-flight background probe (cached roster: %s)',
  async (cached) => {
    const mx = client();
    const room = addRoom(mx, 'carrier', agent);
    const foreground = deferredResponse();
    const Wrapper = wrapperFor(mx);
    const Invite = () => {
      useKnownMindroomAgents(room);
      return null;
    };
    const tree = (open: boolean) => (
      <Wrapper>
        <DiscoverableMindroomAgentsFeature />
        {open && <Invite />}
      </Wrapper>
    );
    const matrixSend = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockImplementation((_path, init) => {
        if (!init?.background) return foreground.promise;
        return new Promise((_resolve, reject) => {
          init.signal?.addEventListener(
            'abort',
            () => reject(new DOMException('Aborted', 'AbortError')),
            {
              once: true,
            }
          );
        });
      });
    if (cached) matrixSend.mockResolvedValueOnce(Response.json(agents()));
    const view = render(tree(false));
    if (cached) {
      await waitFor(() =>
        expect(queryClient.getQueriesData({ queryKey: ['discoverable-mindroom-agents'] })).toEqual([
          [expect.any(Array), [HELPER]],
        ])
      );
      act(() => {
        void queryClient.refetchQueries();
      });
    }
    const backgroundCall = cached ? 1 : 0;
    await waitFor(() =>
      expect(matrixSend.mock.calls[backgroundCall]?.[1]).toMatchObject({ background: true })
    );
    const signal = matrixSend.mock.calls[backgroundCall]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);

    await act(async () => view.rerender(tree(true)));
    expect(signal?.aborted).toBe(true);
    expect(matrixSend.mock.calls[backgroundCall + 1]?.[1]).toMatchObject({ background: false });
    expect(matrixSend).toHaveBeenCalledTimes(backgroundCall + 2);

    const foregroundSignal = matrixSend.mock.calls[backgroundCall + 1]?.[1]?.signal;
    view.rerender(tree(false));
    await act(async () => view.rerender(tree(true)));
    expect(foregroundSignal?.aborted).toBe(false);
    expect(matrixSend).toHaveBeenCalledTimes(backgroundCall + 2);
    await act(async () => foreground.resolve(Response.json(agents(TEAM))));
  }
);

it.each(['empty', 'denied'])(
  'keeps a Matrix roster after Invite closes, until it becomes %s',
  async (revocation) => {
    const mx = client();
    const room = addRoom(mx, 'carrier', agent, DEPLOYMENT);
    addRoom(mx, 'unprobed', OTHER_AGENT, DEPLOYMENT);
    const stopTrust = registerTrustClient(mx);
    const Wrapper = wrapperFor(mx, { apiUrl: DEPLOYMENT, trustedApiUrls: [DEPLOYMENT] });
    const Invite = () => <div>{[...useKnownMindroomAgents(room)].join(',')}</div>;
    const tree = (open: boolean) => (
      <Wrapper>
        <DiscoverableMindroomAgentsFeature />
        {open && <Invite />}
      </Wrapper>
    );
    send.mockImplementation(async () => Response.json({ agents: [] }));
    const matrixSend = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockResolvedValueOnce(Response.json(agents()))
      .mockResolvedValueOnce(
        revocation === 'empty' ? Response.json({ agents: [] }) : new Response(null, { status: 403 })
      );
    try {
      const view = render(tree(false));
      await waitFor(() =>
        expect(queryClient.getQueriesData({ queryKey: ['discoverable-mindroom-agents'] })).toEqual([
          [expect.any(Array), []],
        ])
      );
      expect(matrixSend).not.toHaveBeenCalled();
      view.rerender(tree(true));
      await view.findByText(HELPER);
      view.rerender(tree(false));
      expect(isTrustedMindroomAgent(HELPER, VIEWER, room)).toBe(true);

      await act(async () => queryClient.refetchQueries({ type: 'active' }));
      await waitFor(() => expect(isTrustedMindroomAgent(HELPER, VIEWER, room)).toBe(false));
      expect(matrixSend.mock.contexts).toMatchObject([
        { target: { roomId: room.roomId } },
        { target: { roomId: room.roomId } },
      ]);
    } finally {
      stopTrust();
    }
  }
);

it('removes the exact Invite registration when overlapping A, B, A rooms close', async () => {
  const mx = client();
  const a = addRoom(mx, 'a', agent);
  const b = addRoom(mx, 'b', OTHER_AGENT);
  const Wrapper = wrapperFor(mx);
  const Invite = ({ room }: { room: Room }) => {
    useKnownMindroomAgents(room);
    return null;
  };
  const tree = (oldA: boolean, showB: boolean, newA: boolean) => (
    <Wrapper>
      <DiscoverableMindroomAgentsFeature />
      {oldA && <Invite room={a} />}
      {showB && <Invite room={b} />}
      {newA && <Invite room={a} />}
    </Wrapper>
  );
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockImplementation(async () => Response.json(agents()));
  const view = render(tree(true, false, false));
  await waitFor(() =>
    expect(queryClient.getQueriesData({ queryKey: ['discoverable-mindroom-agents'] })).toEqual([
      [expect.any(Array), [HELPER]],
      [expect.any(Array), [HELPER]],
    ])
  );
  view.rerender(tree(true, true, false));
  view.rerender(tree(true, true, true));

  const expectForeground = async (room: Room) => {
    matrixSend.mockClear();
    await act(async () => queryClient.refetchQueries({ type: 'active' }));
    expect(matrixSend).toHaveBeenCalledTimes(2);
    const foreground = matrixSend.mock.calls.findIndex(([, init]) => init?.background === false);
    expect(matrixSend.mock.contexts[foreground]).toMatchObject({ target: { roomId: room.roomId } });
  };
  view.rerender(tree(false, true, true));
  await expectForeground(a);
  view.rerender(tree(false, true, false));
  await expectForeground(b);
});

it.each([true, false])(
  'reads over Matrix HTTP with a carrier in the current room: %s',
  async (current) => {
    const { mx, onHttp, reply } = setupMatrixHttp();
    vi.mocked(mx.getRoom).mockRestore();
    const carrier = addRoom(mx, 'carrier', agent);
    const room = current ? carrier : addRoom(mx, 'human');
    addRoom(mx, 'same-installation', agent);
    onHttp.mockImplementation((request) =>
      reply(request, { ...P4_RESPONSE, body_b64: btoa(JSON.stringify(agents())) })
    );
    const { result } = mount(mx, room);
    await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
    expect(onHttp).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ method: 'GET', path: PATH }),
      expect.any(String)
    );
    expect(send).not.toHaveBeenCalled();
  }
);

it('falls back to Matrix after the direct HTTP deadline', async () => {
  vi.useFakeTimers();
  const mx = client();
  addRoom(mx, 'carrier', agent);
  send.mockImplementationOnce(
    (_origin, _path, { signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), {
          once: true,
        });
      })
  );
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValue(Response.json(agents()));
  const { result } = mount(mx, addRoom(mx, 'human'), { apiUrl: DEPLOYMENT });

  // The direct-only roster waits for OpenID binding and room routing, not a health probe.
  expect(send).not.toHaveBeenCalled();
  await act(async () => {});
  expect(send).toHaveBeenCalledExactlyOnceWith(
    DEPLOYMENT,
    PATH,
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
  await act(async () => vi.advanceTimersByTimeAsync(7999));
  expect(matrixSend).not.toHaveBeenCalled();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1);
    await vi.dynamicImportSettled();
    await vi.runOnlyPendingTimersAsync();
  });
  expect(matrixSend).toHaveBeenCalledOnce();
  expect(result.current).toEqual(new Set([HELPER]));
});

it.each(['offline', 404, 405, 'malformed 200'])(
  'falls back to the joined room Matrix carrier after %s from direct HTTP',
  async (failure) => {
    const mx = client();
    const carrier = addRoom(mx, 'carrier', agent);
    addRoom(mx, 'same-deployment', agent);
    const matrixSend = vi.spyOn(MatrixHttpCarrier.prototype, 'send');
    matrixSend.mockResolvedValue(Response.json(agents()));
    if (failure === 'offline') send.mockRejectedValueOnce(new TypeError('Offline'));
    else
      send.mockResolvedValueOnce(
        typeof failure === 'number' ? new Response(null, { status: failure }) : Response.json({})
      );

    const { result } = mount(mx, addRoom(mx, 'human'), { apiUrl: DEPLOYMENT });
    await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
    expect(send).toHaveBeenCalledTimes(1);
    expect(matrixSend).toHaveBeenCalledExactlyOnceWith(
      PATH,
      expect.objectContaining({ method: 'GET', carrier: 'matrix', background: true })
    );
    expect(matrixSend.mock.contexts[0]).toMatchObject({ target: { roomId: carrier.roomId } });
  }
);

it('waits for the matching primary query and treats an empty 200 as success', async () => {
  const mx = client();
  addRoom(mx, 'carrier', agent);
  const primary = deferredResponse();
  send.mockReturnValueOnce(primary.promise);
  const matrixSend = vi.spyOn(MatrixHttpCarrier.prototype, 'send');
  const human = addRoom(mx, 'human');
  const { result } = mount(mx, human, { apiUrl: DEPLOYMENT });
  await act(async () => {});
  expect(matrixSend).not.toHaveBeenCalled();
  await act(async () => primary.resolve(Response.json({ agents: [] })));
  expect(result.current.size).toBe(0);
  expect(matrixSend).not.toHaveBeenCalled();
});

it('discovers the foreground room over Matrix without waiting for direct HTTP', async () => {
  const mx = client();
  const room = addRoom(mx, 'current', agent);
  const primary = deferredResponse();
  send.mockReturnValueOnce(primary.promise);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValue(Response.json(agents()));
  const { result } = mount(mx, room, { apiUrl: DEPLOYMENT });

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  await act(async () => primary.resolve(new Response(null, { status: 404 })));
  expect(send).toHaveBeenCalledTimes(1);
  expect(matrixSend).toHaveBeenCalledExactlyOnceWith(
    PATH,
    expect.objectContaining({ carrier: 'matrix', background: false })
  );
  expect(matrixSend.mock.contexts[0]).toMatchObject({ target: { roomId: room.roomId } });
});

const CODEX_PATH = '/api/client/codex-usage/available';

const mockMatrixAccountReads = (
  answer: (path: string, roomId: string) => Response | Promise<Response>,
  mx: MatrixClient
) => {
  const requests = vi.fn<(path: string, roomId: string) => void>();
  vi.spyOn(MatrixHttpCarrier.prototype, 'send').mockImplementation(async function (
    this: MatrixHttpCarrier,
    path
  ) {
    const { roomId } = Reflect.get(this, 'target') as { roomId: string };
    requests(path, roomId);
    const response = await answer(path, roomId);
    const userId = mx
      .getRoom(roomId)!
      .getJoinedMembers()
      .find((m) => m.userId !== VIEWER)!.userId;
    responseTargetKeys.set(response, matrixPeerKey(roomId, userId));
    return response;
  });
  return requests;
};

const mountAccountReads = (mx: MatrixClient) => {
  const Wrapper = wrapperFor(mx);
  return renderHook(
    () => ({
      roster: useDiscoverableMindroomAgents(),
      codex: usePersonalCodexAvailability().servers,
    }),
    {
      wrapper: ({ children }) => (
        <Wrapper>
          <PersonalCodexAvailability>{children}</PersonalCodexAvailability>
        </Wrapper>
      ),
    }
  );
};

it('refreshes one roster and one Codex capability per steward across ten bound rooms, three DMs and a second server', async () => {
  const mx = client();
  const first = addRoom(mx, 'room-0', agent);
  for (let i = 0; i < 10; i += 1) {
    const room = i === 0 ? first : addRoom(mx, `room-${i}`, i === 1 ? undefined : agent);
    const extra = `@mindroom_extra${i}:example.org`;
    addPeers(room, extra);
    bindRouter(room, agent, [agent, extra]);
    if (i === 1) {
      vi.mocked(room.membersLoaded).mockReturnValue(false);
      expect(room.getMember(agent)).toBeNull();
      expect(matrixInstallation(mx, room, room.roomId).key).toBe(`bound:${agent}`);
    }
  }
  const dms = Array.from({ length: 3 }, (_, i) => {
    const dmAgent = `@mindroom_extra${i}:example.org`;
    const dm = addRoom(mx, `dm-${i}`, dmAgent);
    bindRouter(dm, dmAgent);
    return dm;
  });
  const second = addRoom(mx, 'second', OTHER_AGENT);
  bindRouter(second, OTHER_AGENT);
  const requests = mockMatrixAccountReads(
    (path, id) =>
      Response.json(
        path === CODEX_PATH ? { available: true } : id === second.roomId ? agents() : { agents: [] }
      ),
    mx
  );
  const { result } = mountAccountReads(mx);
  await waitFor(() => {
    expect(result.current.roster).toEqual(new Set([HELPER]));
    expect(result.current.codex).toHaveLength(5);
  });
  expect(requests).toHaveBeenCalledTimes(10);
  requests.mockClear();
  await act(async () => queryClient.refetchQueries({ type: 'active' }));
  expect(requests.mock.calls.sort()).toEqual(
    [first, ...dms, second]
      .flatMap(({ roomId }) => [
        [PATH, roomId],
        [CODEX_PATH, roomId],
      ])
      .sort()
  );
});

it.each(['leave', 'ban'])(
  'refreshes both rooms when one steward membership is %s',
  async (membership) => {
    const mx = client();
    const first = addRoom(mx, 'first', agent);
    const other = addRoom(mx, 'other', OTHER_AGENT);
    for (const room of [first, other]) bindRouter(room, agent, [agent, OTHER_AGENT]);
    other.currentState.setStateEvents([
      new MatrixEvent({
        room_id: other.roomId,
        type: 'm.room.member',
        sender: VIEWER,
        state_key: agent,
        content: { membership },
      }),
    ]);
    expect(other.getMember(agent)?.membership).toBe(membership);
    expect(matrixInstallation(mx, first, first.roomId).key).toBe(`bound:${agent}`);
    expect(matrixInstallation(mx, other, other.roomId).key).toBe(`bound:${agent}\0${OTHER_AGENT}`);

    const requests = mockMatrixAccountReads(
      (path, id) =>
        Response.json(
          path === CODEX_PATH
            ? { available: true }
            : id === first.roomId
              ? { agents: [] }
              : agents()
        ),
      mx
    );
    const { result } = mountAccountReads(mx);
    await waitFor(() => {
      expect(result.current.roster).toEqual(new Set([HELPER]));
      expect(result.current.codex).toHaveLength(2);
    });
    requests.mockClear();
    await act(async () => queryClient.refetchQueries({ type: 'active' }));
    expect(requests.mock.calls.sort()).toEqual(
      [first, other]
        .flatMap(({ roomId }) => [
          [PATH, roomId],
          [CODEX_PATH, roomId],
        ])
        .sort()
    );
  }
);

it('walks past four failed rooms and rechecks Codex when the answering room is left', async () => {
  const mx = client();
  const rooms = Array.from({ length: 6 }, (_, i) => {
    const room = addRoom(mx, `room-${i}`, agent);
    bindRouter(room, agent);
    return room;
  });
  const answering = rooms[4]!;
  const last = rooms[5]!;
  const requests = mockMatrixAccountReads(
    (path, id) =>
      id === answering.roomId || id === last.roomId
        ? Response.json(path === CODEX_PATH ? { available: true } : agents())
        : new Response(null, { status: 503 }),
    mx
  );
  const { result } = mountAccountReads(mx);
  await waitFor(() => {
    expect(result.current.roster).toEqual(new Set([HELPER]));
    expect(result.current.codex[0]?.targetKey).toBe(matrixPeerKey(answering.roomId, agent));
  });
  for (const path of [PATH, CODEX_PATH]) {
    expect(
      requests.mock.calls.filter(([requested]) => requested === path).map(([, id]) => id)
    ).toEqual(rooms.slice(0, 5).map(({ roomId }) => roomId));
  }
  act(() => {
    answering.updateMyMembership('leave');
    mx.emit(RoomEvent.MyMembership, answering, 'leave', 'join');
  });
  await waitFor(() =>
    expect(result.current.codex[0]?.targetKey).toBe(matrixPeerKey(last.roomId, agent))
  );
});

it('retries a transient personal Codex failure over Matrix', async () => {
  const mx = client();
  const room = addRoom(mx, 'room', agent);
  bindRouter(room, agent);
  const codex = vi
    .fn<() => Response>()
    .mockReturnValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(() => Response.json({ available: true }));
  const requests = mockMatrixAccountReads(
    (path) => (path === CODEX_PATH ? codex() : Response.json(agents())),
    mx
  );
  const { result } = mountAccountReads(mx);
  await waitFor(() => expect(result.current.codex).toMatchObject([{ label: agent }]), {
    timeout: 2_500,
  });
  expect(requests.mock.calls.filter(([path]) => path === CODEX_PATH)).toEqual([
    [CODEX_PATH, room.roomId],
    [CODEX_PATH, room.roomId],
  ]);
});

it.each([true, false])(
  'keeps a room served by an unlisted agent separate (steward roster: %s)',
  async (hasRoster) => {
    const mx = client();
    const first = addRoom(mx, 'first', agent);
    const other = addRoom(mx, 'other', OTHER_AGENT);
    for (const room of [first, other]) bindRouter(room, agent, hasRoster ? [agent] : undefined);
    vi.mocked(other.membersLoaded).mockReturnValue(false);
    expect(other.getMember(agent)).toBeNull();
    const requests = mockMatrixAccountReads(
      (_path, id) => Response.json(id === first.roomId ? { agents: [] } : agents()),
      mx
    );
    const { result } = mount(mx, undefined);
    await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
    expect(requests.mock.calls).toEqual([
      [PATH, first.roomId],
      [PATH, other.roomId],
    ]);
  }
);

it('tries distinct peer sets sharing a bound router when the older room fails', async () => {
  const mx = client();
  const room = addRoom(mx, 'current', agent);
  const other = addRoom(mx, 'other', OTHER_AGENT);
  bindRouter(room, agent);
  bindRouter(other, agent);
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(agents()));
  const { result } = mount(mx, undefined, { apiUrl: DEPLOYMENT });

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledTimes(1);
  expect(matrixSend.mock.contexts).toMatchObject([
    { target: { roomId: room.roomId } },
    { target: { roomId: other.roomId } },
  ]);
});

it('publishes a reachable sibling roster to Invite after the shell carrier fails', async () => {
  const mx = client();
  const older = addRoom(mx, 'older', agent);
  const reachable = addRoom(mx, 'reachable', agent);
  bindRouter(older, agent);
  bindRouter(reachable, agent);
  const dispose = registerTrustClient(mx);
  const failure = deferredResponse();
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockReturnValueOnce(failure.promise)
    .mockResolvedValueOnce(Response.json(agents()));
  try {
    const shell = mount(mx, undefined);
    await waitFor(() => expect(matrixSend).toHaveBeenCalledTimes(1));
    const invite = renderHook(useKnownMindroomAgents, {
      wrapper: ({ children }) => (
        <QueryClientProvider client={queryClient}>
          <MatrixClientProvider value={mx}>{children}</MatrixClientProvider>
        </QueryClientProvider>
      ),
    });
    await act(async () => failure.resolve(new Response(null, { status: 503 })));
    await waitFor(() => expect(invite.result.current).toEqual(new Set([HELPER])));
    expect(shell.result.current).toEqual(new Set([HELPER]));
    expect(matrixSend.mock.contexts).toMatchObject([
      { target: { roomId: older.roomId } },
      { target: { roomId: reachable.roomId } },
    ]);
    invite.unmount();
    expect(isTrustedMindroomAgent(HELPER, VIEWER, reachable)).toBe(true);
  } finally {
    dispose();
  }
});

it('promotes the Invite room when an equivalent older room has an empty roster', async () => {
  const mx = client();
  const older = addRoom(mx, 'older', agent);
  const opened = addRoom(mx, 'opened', agent);
  bindRouter(older, agent);
  bindRouter(opened, agent);
  const stopTrust = registerTrustClient(mx);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json({ agents: [] }))
    .mockResolvedValueOnce(Response.json(agents()));
  const Wrapper = wrapperFor(mx);
  const Invite = () => <div>{[...useKnownMindroomAgents(opened)].join(',')}</div>;
  const tree = (open: boolean) => (
    <Wrapper>
      <DiscoverableMindroomAgentsFeature />
      {open && <Invite />}
    </Wrapper>
  );
  try {
    const view = render(tree(false));
    await waitFor(() =>
      expect(queryClient.getQueriesData({ queryKey: ['discoverable-mindroom-agents'] })).toEqual(
        expect.arrayContaining([[expect.any(Array), []]])
      )
    );
    expect(matrixSend).toHaveBeenCalledTimes(1);

    view.rerender(tree(true));
    await view.findByText(HELPER);
    expect(matrixSend.mock.contexts).toMatchObject([
      { target: { roomId: older.roomId } },
      { target: { roomId: opened.roomId } },
    ]);
    expect(matrixSend.mock.calls[1]?.[1]).toMatchObject({ carrier: 'matrix', background: false });

    view.rerender(tree(false));
    expect(isTrustedMindroomAgent(HELPER, VIEWER, opened)).toBe(true);
  } finally {
    stopTrust();
  }
});

it('does not restore a removed agent from a sibling roster when leaving the first room', async () => {
  vi.useFakeTimers();
  const mx = client();
  const first = addRoom(mx, 'first', agent);
  const sibling = addRoom(mx, 'sibling', agent);
  bindRouter(first, agent, [agent]);
  bindRouter(sibling, agent, [agent]);
  const stopTrust = registerTrustClient(mx);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockImplementation(async () => Response.json(agents()));
  const Wrapper = wrapperFor(mx);
  const Invite = () => {
    useKnownMindroomAgents(sibling);
    return null;
  };
  const tree = (open: boolean) => (
    <Wrapper>
      <DiscoverableMindroomAgentsFeature />
      {open && <Invite />}
    </Wrapper>
  );
  try {
    const view = render(tree(false));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(true);
    view.rerender(tree(true));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(matrixSend.mock.contexts).toMatchObject([
      { target: { roomId: first.roomId } },
      { target: { roomId: sibling.roomId } },
    ]);
    expect(
      queryClient
        .getQueriesData({ queryKey: ['discoverable-mindroom-agents'] })
        .map(([, data]) => data)
    ).toEqual([[HELPER], [HELPER]]);
    view.rerender(tree(false));

    matrixSend.mockClear().mockImplementation(async () => Response.json({ agents: [] }));
    await act(async () => vi.advanceTimersByTimeAsync(300_050));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(false);
    const refreshes = matrixSend.mock.contexts.slice();

    // Leave before any newly started query can replace the cached sibling answer.
    matrixSend.mockReturnValue(deferredResponse().promise);
    act(() => {
      first.updateMyMembership('leave');
      mx.emit(RoomEvent.MyMembership, first, 'leave', 'join');
    });
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(false);
    expect(refreshes).toMatchObject([
      { target: { roomId: first.roomId } },
      { target: { roomId: sibling.roomId } },
    ]);
  } finally {
    stopTrust();
  }
});

it('refreshes only the successful sibling, then falls back and expires stale rosters after errors', async () => {
  vi.useFakeTimers();
  const mx = client();
  const preferred = addRoom(mx, 'preferred', agent);
  const sibling = addRoom(mx, 'sibling', agent);
  bindRouter(preferred, agent);
  bindRouter(sibling, agent);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(agents()))
    .mockImplementation(async () => new Response(null, { status: 503 }));
  const { result } = mount(mx, undefined);
  await act(async () => vi.advanceTimersByTimeAsync(10));
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(result.current).toEqual(new Set([HELPER]));
  expect(matrixSend).toHaveBeenCalledTimes(2);

  const roomId = (context: unknown) => (context as { target: { roomId: string } }).target.roomId;
  const probes = (room: Room) =>
    matrixSend.mock.contexts.filter((context) => roomId(context) === room.roomId).length;
  await act(async () => vi.advanceTimersByTimeAsync(30_010));
  expect(probes(preferred)).toBe(1);
  await act(async () => vi.advanceTimersByTimeAsync(270_010));
  expect(probes(sibling)).toBe(2);
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(probes(preferred)).toBe(2);
  expect(result.current).toEqual(new Set([HELPER]));

  await act(async () => vi.advanceTimersByTimeAsync(330_010));
  expect(result.current.size).toBe(0);
  const preferredAtExpiry = probes(preferred);
  const siblingAtExpiry = probes(sibling);
  matrixSend.mockImplementation(async function (this: MatrixHttpCarrier) {
    return roomId(this) === preferred.roomId
      ? Response.json(agents(TEAM))
      : new Response(null, { status: 503 });
  });
  await act(async () => vi.advanceTimersByTimeAsync(30_010));
  expect(probes(preferred)).toBe(preferredAtExpiry + 1);
  expect(probes(sibling)).toBe(siblingAtExpiry + 1);
  expect(result.current).toEqual(new Set([TEAM]));

  // Once the preferred route recovers, the expired sibling stops polling.
  await act(async () => vi.advanceTimersByTimeAsync(30_010));
  expect(probes(sibling)).toBe(siblingAtExpiry + 1);
});

it('deduplicates unbound installations by the entire unordered peer set', async () => {
  const mx = client();
  const third = '@mindroom_third:example.org';
  const ab = addRoom(mx, 'ab', agent);
  const ac = addRoom(mx, 'ac', agent);
  const ba = addRoom(mx, 'ba', OTHER_AGENT);
  addPeers(ab, OTHER_AGENT);
  addPeers(ac, third);
  addPeers(ba, agent);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json(agents()))
    .mockResolvedValueOnce(Response.json(agents(TEAM)));
  const { result } = mount(mx, undefined);

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER, TEAM])));
  expect(matrixSend.mock.contexts).toMatchObject([
    { target: { roomId: ab.roomId } },
    { target: { roomId: ac.roomId } },
  ]);
});

it('retains S3 trust after a transient Matrix refresh failure and retries sooner', async () => {
  vi.useFakeTimers();
  const mx = client();
  addRoom(mx, 'carrier', agent);
  const dispose = registerTrustClient(mx);
  try {
    const matrixSend = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockResolvedValueOnce(Response.json(agents()))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(agents(TEAM)));
    mount(mx, undefined);
    await act(async () => vi.advanceTimersByTimeAsync(10));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(30_010));
    expect(matrixSend).toHaveBeenCalledTimes(1);
    await act(async () => vi.advanceTimersByTimeAsync(270_010));
    expect(matrixSend).toHaveBeenCalledTimes(2);
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(30_010));
    expect(matrixSend).toHaveBeenCalledTimes(3);
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(false);
    expect(isTrustedMindroomAgent(TEAM, VIEWER)).toBe(true);
  } finally {
    dispose();
  }
});

it('expires stale S3 trust and the Invite roster after sustained backend errors', async () => {
  vi.useFakeTimers();
  const mx = client();
  addRoom(mx, 'carrier', agent);
  const dispose = registerTrustClient(mx);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json(agents()))
    .mockImplementation(async () => new Response(null, { status: 503 }));
  const Wrapper = wrapperFor(mx);
  try {
    const { result } = renderHook(() => useKnownMindroomAgents(), {
      wrapper: ({ children }) => (
        <Wrapper>
          <DiscoverableMindroomAgentsFeature />
          {children}
        </Wrapper>
      ),
    });
    await act(async () => vi.advanceTimersByTimeAsync(10));
    await act(async () => vi.advanceTimersByTimeAsync(10));
    expect(result.current).toEqual(new Set([HELPER]));

    await act(async () => vi.advanceTimersByTimeAsync(300_010));
    expect(matrixSend).toHaveBeenCalledTimes(2);
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(true);
    expect(result.current).toEqual(new Set([HELPER]));

    const query = queryClient.getQueryCache().find({
      queryKey: ['discoverable-mindroom-agents'],
      exact: false,
    });
    if (!query) throw new Error('Expected a roster query.');

    // A retry error exactly ten minutes after success still retains the roster and trust.
    await act(async () =>
      vi.advanceTimersByTimeAsync(query.state.dataUpdatedAt + 600_000 - Date.now())
    );
    expect(query.state.errorUpdatedAt - query.state.dataUpdatedAt).toBe(600_000);
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(true);
    expect(result.current).toEqual(new Set([HELPER]));

    await act(async () => vi.advanceTimersByTimeAsync(30_010));
    expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(false);
    expect(result.current.size).toBe(0);
  } finally {
    act(dispose);
  }
});

it.each([true, false])(
  'discovers distinct Matrix installations behind one unsupported deployment URL (bound: %s)',
  async (bound) => {
    const mx = client();
    const first = addRoom(mx, 'first', agent);
    const second = addRoom(mx, 'second', OTHER_AGENT);
    const duplicate = addRoom(mx, 'duplicate', agent);
    if (bound) {
      bindRouter(first, agent);
      bindRouter(second, OTHER_AGENT);
      bindRouter(duplicate, agent);
    }
    send.mockResolvedValueOnce(new Response(null, { status: 404 }));
    const matrixSend = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockResolvedValueOnce(Response.json({ agents: [] }))
      .mockResolvedValueOnce(Response.json(agents()));
    const { result } = mount(mx, undefined, { apiUrl: DEPLOYMENT });

    await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
    expect(send).toHaveBeenCalledTimes(1);
    expect(matrixSend.mock.contexts).toEqual([
      expect.objectContaining({ target: expect.objectContaining({ roomId: first.roomId }) }),
      expect.objectContaining({ target: expect.objectContaining({ roomId: second.roomId }) }),
    ]);
  }
);

it('discovers a distinct bound router when the hybrid primary succeeds over Matrix', async () => {
  const mx = client();
  const room = addRoom(mx, 'current', agent);
  const sibling = addRoom(mx, 'sibling', agent);
  const other = addRoom(mx, 'other', OTHER_AGENT);
  bindRouter(room, agent);
  bindRouter(sibling, agent);
  bindRouter(other, OTHER_AGENT);
  send.mockRejectedValueOnce(new MindroomServerError('Offline', 0));
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockImplementation(async (_path, init) =>
      Response.json(init?.background ? agents() : { agents: [] })
    );
  const { result } = mount(mx, room, { apiUrl: DEPLOYMENT });

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  await waitFor(() => expect(matrixSend).toHaveBeenCalledTimes(2));
  expect(matrixSend.mock.contexts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ target: expect.objectContaining({ roomId: room.roomId }) }),
      expect.objectContaining({ target: expect.objectContaining({ roomId: other.roomId }) }),
    ])
  );
});

it('uses a sibling room instead of reprobing a failed Matrix-only primary', async () => {
  const mx = client();
  const room = addRoom(mx, 'current', agent);
  const sibling = addRoom(mx, 'sibling', agent);
  bindRouter(room, agent);
  bindRouter(sibling, agent);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json(agents()));
  const { result } = mount(mx, room);

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(matrixSend.mock.contexts).toMatchObject([
    { target: { roomId: room.roomId } },
    { target: { roomId: sibling.roomId } },
  ]);
});

it('unions a Matrix-only roster with a successful direct roster from the preference', async () => {
  const mx = client();
  addRoom(mx, 'carrier', agent);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValue(Response.json(agents(TEAM)));
  const { result } = mount(mx, addRoom(mx, 'human'), undefined, PERSONAL);

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER, TEAM])));
  expect(matrixSend).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});

it('discovers a second Matrix installation even when the first has an empty roster', async () => {
  const mx = client();
  const first = addRoom(mx, 'first', agent);
  const second = addRoom(mx, 'second', OTHER_AGENT);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json({ agents: [] }))
    .mockResolvedValueOnce(Response.json(agents()));
  const request = vi.spyOn(MindroomTransport.prototype, 'withResponse');
  const { result } = mount(mx, addRoom(mx, 'human'));

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(send).not.toHaveBeenCalled();
  expect(matrixSend).toHaveBeenCalledTimes(2);
  expect(request.mock.contexts).toEqual([
    expect.objectContaining({ key: matrixPeerKey(first.roomId) }),
    expect.objectContaining({ key: matrixPeerKey(second.roomId) }),
  ]);
});

it('stops probing equivalent rooms after the first reachable sibling', async () => {
  const mx = client();
  const first = addRoom(mx, 'first', agent);
  for (let i = 0; i < 50; i += 1) addRoom(mx, `duplicate-${i}`, agent);
  addRoom(mx, 'other', OTHER_AGENT);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockImplementation(async () => Response.json(agents()));
  const request = vi.spyOn(MindroomTransport.prototype, 'withResponse');
  const { result } = mount(mx, addRoom(mx, 'human'));

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  await waitFor(() => expect(matrixSend).toHaveBeenCalledTimes(3));
  expect(request.mock.contexts).toEqual([
    expect.objectContaining({ key: matrixPeerKey(first.roomId) }),
    expect.objectContaining({ key: matrixPeerKey('!other:example.org') }),
    expect.objectContaining({ key: matrixPeerKey('!duplicate-0:example.org') }),
  ]);
});

it.each([null, PERSONAL, ''])(
  'discovers agents for a human-only installation with preference %j',
  async (preference) => {
    const mx = client();
    send.mockImplementation(async (origin) =>
      Response.json(agents(origin === PERSONAL ? TEAM : HELPER))
    );
    const { result } = mount(mx, addRoom(mx, 'human'), { apiUrl: `${DEPLOYMENT}/` }, preference);
    await waitFor(() =>
      expect(result.current).toEqual(new Set(preference ? [HELPER, TEAM] : [HELPER]))
    );
    expect(send.mock.calls.map(([origin]) => origin)).toEqual(
      preference ? [DEPLOYMENT, PERSONAL] : [DEPLOYMENT]
    );
  }
);

it.each([true, false])(
  'uses a trusted cross-room origin only with bound OpenID: %s',
  async (bound) => {
    vi.mocked(readOpenIdBinding).mockResolvedValue(bound);
    const mx = client();
    addRoom(mx, 'publisher', agent, PUBLISHED);
    addRoom(mx, 'untrusted', agent, PERSONAL);
    const room = addRoom(mx, 'human');
    const request = vi.spyOn(MindroomTransport.prototype, 'withResponse');
    const { result } = mount(mx, room, { apiUrl: DEPLOYMENT, trustedApiUrls: [PUBLISHED] }, '');
    await waitFor(() => expect(result.current.has(HELPER)).toBe(true));
    await act(async () => {});
    expect(new Set(send.mock.calls.map(([origin]) => origin))).toEqual(
      new Set(bound ? [DEPLOYMENT, PUBLISHED] : [DEPLOYMENT])
    );
    expect(
      request.mock.contexts.every((route) => route instanceof MindroomTransport && !route.hasMatrix)
    ).toBe(true);
  }
);

it('keeps only valid same-homeserver agent and team MXIDs', async () => {
  const mx = client();
  send.mockResolvedValueOnce(
    Response.json({
      agents: [
        ...agents().agents,
        { user_id: TEAM, kind: 'team' },
        { user_id: '@visitor:elsewhere.example', kind: 'agent' },
        { user_id: '@human:example.org', kind: 'human' },
        { user_id: '#alias:example.org', kind: 'agent' },
        { user_id: 123, kind: 'team' },
        {},
        null,
      ],
    })
  );
  const { result } = mount(mx, addRoom(mx, 'room'), { apiUrl: DEPLOYMENT });
  await waitFor(() => expect(result.current).toEqual(new Set([HELPER, TEAM])));
});

it.each([404, 405])(
  'remembers an unsupported route across remounts until its cooldown expires (%s)',
  async (status) => {
    const mx = client();
    const room = addRoom(mx, 'room');
    const config = { apiUrl: DEPLOYMENT };
    const startedAt = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    send.mockResolvedValueOnce(new Response(null, { status }));
    const first = mount(mx, room, config);
    await act(async () => {});
    expect(first.result.current.size).toBe(0);
    first.unmount();

    now.mockReturnValue(startedAt + 5 * 60_000 - 1);
    const duringCooldown = mount(mx, room, config);
    await act(async () => {});
    expect(duringCooldown.result.current.size).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    duringCooldown.unmount();

    now.mockReturnValue(startedAt + 5 * 60_000);
    const upgraded = mount(mx, room, config);
    await waitFor(() => expect(upgraded.result.current).toEqual(new Set([HELPER])));
    expect(send).toHaveBeenCalledTimes(2);
  }
);

it.each(['503', 'network', 'bad JSON', 'missing agents array'])(
  'silently handles %s',
  async (failure) => {
    const mx = client();
    const room = addRoom(mx, 'room');
    if (failure === 'network') send.mockRejectedValueOnce(new TypeError('Offline'));
    else if (failure === '503') send.mockResolvedValueOnce(new Response(null, { status: 503 }));
    else if (failure === 'bad JSON') send.mockResolvedValueOnce(new Response('{'));
    else send.mockResolvedValueOnce(Response.json({ agents: {} }));
    const first = mount(mx, room, { apiUrl: DEPLOYMENT });
    await act(async () => {});
    expect(first.result.current.size).toBe(0);
    first.unmount();
    const again = mount(mx, room, { apiUrl: DEPLOYMENT });
    await waitFor(() => expect(again.result.current).toEqual(new Set([HELPER])));
  }
);

it('shares in-flight work until the last subscriber closes and reuses success for 30 seconds', async () => {
  const mx = client();
  const room = addRoom(mx, 'room');
  const config = { apiUrl: DEPLOYMENT };
  const answer = deferredResponse();
  send.mockReturnValueOnce(answer.promise);
  const first = mount(mx, room, config);
  const second = mount(mx, room, config);
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  first.unmount();
  expect(send.mock.calls[0]?.[2].signal?.aborted).toBe(false);
  await act(async () => answer.resolve(Response.json(agents())));
  await waitFor(() => expect(second.result.current).toEqual(new Set([HELPER])));
  second.unmount();
  const cached = mount(mx, room, config);
  await waitFor(() => expect(cached.result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledTimes(1);
  cached.unmount();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000);
  send.mockResolvedValueOnce(Response.json(agents(TEAM)));
  const expired = mount(mx, room, config);
  await waitFor(() => expect(expired.result.current).toEqual(new Set([TEAM])));
  expect(send).toHaveBeenCalledTimes(2);
});

it('aborts and discards a late answer when the viewer changes', async () => {
  const mx = client();
  const room = addRoom(mx, 'first');
  const answer = deferredResponse();
  send.mockReturnValueOnce(answer.promise);
  const { result, rerender } = mount(mx, room, { apiUrl: DEPLOYMENT });
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  const signal = send.mock.calls[0]?.[2].signal;
  vi.spyOn(mx, 'getUserId').mockReturnValue('@bob:example.org');
  rerender(room);
  expect(signal?.aborted).toBe(true);
  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  await act(async () => answer.resolve(Response.json(agents(TEAM))));
  expect(result.current).toEqual(new Set([HELPER]));
});

it('discovers custom agents without an open room and clears trust when the client stops', async () => {
  const mx = client();
  const dispose = registerTrustClient(mx);
  try {
    mount(mx, undefined, { apiUrl: DEPLOYMENT });
    await waitFor(() => expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(true));
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    dispose();
  }
  expect(isTrustedMindroomAgent(HELPER, VIEWER)).toBe(false);
});

it('discovers distinct Matrix installations from the shell even with a successful direct fallback', async () => {
  const mx = client();
  const first = addRoom(mx, 'first', OTHER_AGENT);
  const duplicate = addRoom(mx, 'duplicate', OTHER_AGENT);
  bindRouter(first, OTHER_AGENT);
  bindRouter(duplicate, OTHER_AGENT);
  // These rooms have no published origin; both routes inherit the deployment URL.
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValue(Response.json(agents(TEAM)));
  const dm = addRoom(mx, 'routerless-dm');
  const dispose = registerTrustClient(mx);
  try {
    const { result } = mount(mx, undefined, { apiUrl: DEPLOYMENT });
    await waitFor(() => expect(result.current).toEqual(new Set([HELPER, TEAM])));
    expect(isTrustedMindroomAgent(TEAM, VIEWER, dm)).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(matrixSend).toHaveBeenCalledTimes(1);
    expect(matrixSend.mock.contexts[0]).toMatchObject({ target: { roomId: first.roomId } });
  } finally {
    dispose();
  }
});

it('does not discover or query rosters without an authenticated client', async () => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: VIEWER });
  const { result } = mount(mx, undefined, { apiUrl: DEPLOYMENT });
  await act(async () => {});
  expect(result.current.size).toBe(0);
  expect(readOpenIdBinding).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it('uses a warm legacy room over a cold room on the same deployment during cooldown', async () => {
  const { mx, onHello, onHttp, reply } = setupMatrixHttp();
  vi.mocked(mx.getRoom).mockRestore();
  addRoom(mx, 'cold', agent, DEPLOYMENT);
  const carrier = addRoom(mx, 'warm', agent, DEPLOYMENT);
  const room = addRoom(mx, 'human');
  send.mockRejectedValueOnce(new MindroomServerError('Offline', 0));
  await expect(directMindroomTransport(mx, DEPLOYMENT)?.send(PATH)).rejects.toMatchObject({
    status: 0,
  });
  // PERSONAL has no fallback room: check that it is still queried, even while backed off.
  send.mockRejectedValueOnce(new MindroomServerError('Offline', 0));
  await expect(directMindroomTransport(mx, PERSONAL)?.send(PATH)).rejects.toMatchObject({
    status: 0,
  });
  send.mockClear().mockImplementation(async (origin) => {
    if (origin === DEPLOYMENT) throw new Error('Direct should be skipped');
    return Response.json(agents(TEAM));
  });
  onHttp.mockImplementation((request) =>
    reply(request, { ...P4_RESPONSE, body_b64: btoa(JSON.stringify(agents())) })
  );
  await mindroomTransport(mx, {
    directOrigin: DEPLOYMENT,
    matrix: { scope: 'room', roomId: carrier.roomId },
  }).send(PATH, { carrier: 'matrix' });
  onHello.mockReset(); // A new room cannot discover a peer now.
  const matrixSend = vi.spyOn(MatrixHttpCarrier.prototype, 'send');
  const { result } = mount(mx, room, { apiUrl: DEPLOYMENT }, PERSONAL);
  await waitFor(() =>
    expect(matrixSend.mock.contexts[0]).toMatchObject({ target: { roomId: carrier.roomId } })
  );
  await waitFor(() => expect(result.current).toEqual(new Set([HELPER, TEAM])));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    PERSONAL,
    PATH,
    expect.objectContaining({ method: 'GET' })
  );
  expect(onHello).not.toHaveBeenCalled();
});

it('reloads the direct roster during cooldown when no Matrix peer is known', async () => {
  const mx = client();
  addRoom(mx, 'carrier', agent, DEPLOYMENT);
  send.mockRejectedValueOnce(new MindroomServerError('Offline', 0));
  const matrixSend = vi.spyOn(MatrixHttpCarrier.prototype, 'send');
  matrixSend.mockRejectedValue(new MatrixHttpDiscoveryError());
  const { result } = mount(mx, addRoom(mx, 'human'), { apiUrl: DEPLOYMENT });
  await waitFor(() => expect(matrixSend).toHaveBeenCalledOnce());
  expect(result.current.size).toBe(0);

  await act(async () => queryClient.getQueryCache().onFocus());
  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(probe).not.toHaveBeenCalled();
});
