// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MINDROOM_SERVER_EVENT } from '../../computer/agentServer';
import { getComputerServicePreferenceAtom } from '../../computer/computerServiceSettings';
import {
  directMindroomTransport,
  MindroomTransport,
  mindroomTransport,
} from '../../computer/mindroomTransport';
import { disposeMindroomTransports } from '../../computer/mindroomTransportLifecycle';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { matrixPeerKey, type MindroomRequestInit } from '../../lib/mindroomHttp';
import { MatrixHttpDiscoveryError, MindroomServerError } from '../../lib/mindroomRequestError';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { P4_RESPONSE } from '../../matrix/matrixHttp.testFixtures';
import { MatrixHttpCarrier } from '../../matrix/matrixHttpTransport';
import { agent, setup as setupMatrixHttp } from '../../matrix/matrixHttpTransport.testHarness';
import { readOpenIdBinding } from '../../matrix/openidAudience';
import { MINDROOM_ROUTER_STATE_EVENT } from '../../matrix/protocol/routerBinding';
import { useDiscoverableMindroomAgents } from './useDiscoverableMindroomAgents';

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
vi.mock('../../computer/clientSessions', () => ({
  clientSessions: (_mx: MatrixClient, origin: string) => ({
    send: (path: string, init: MindroomRequestInit) => send(origin, path, init),
    probe,
    abortPendingSignIn: () => undefined,
  }),
}));
vi.mock('../../matrix/openidAudience', () => ({ readOpenIdBinding: vi.fn() }));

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
const client = () => createClient({ baseUrl: 'https://example.org', userId: VIEWER });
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

const bindRouter = (room: Room, router: string) => {
  const state = { room_id: room.roomId, state_key: '', sender: router };
  room.currentState.setStateEvents([
    new MatrixEvent({ ...state, type: 'm.room.create', content: { room_version: '11' } }),
    new MatrixEvent({
      ...state,
      type: 'm.room.power_levels',
      content: { users: { [router]: 100 } },
    }),
    new MatrixEvent({ ...state, type: MINDROOM_ROUTER_STATE_EVENT, content: { user_id: router } }),
  ]);
};

const mount = (
  mx: MatrixClient,
  room: Room,
  computers?: NonNullable<ClientConfig['mindroom']>['computers'],
  preference: string | null = null
) => {
  clients.add(mx);
  const store = createStore();
  store.set(getComputerServicePreferenceAtom(VIEWER), preference);
  const config: ClientConfig = { mindroom: { computers } };
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <Provider store={store}>
        <MatrixClientProvider value={mx}>
          <ClientConfigProvider value={config}>{children}</ClientConfigProvider>
        </MatrixClientProvider>
      </Provider>
    </QueryClientProvider>
  );
  return renderHook(useDiscoverableMindroomAgents, { initialProps: room, wrapper });
};

beforeEach(() => {
  queryClient = new QueryClient();
  vi.mocked(readOpenIdBinding).mockResolvedValue(true);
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

it('queries a hybrid room backend only once when it matches the deployment URL', async () => {
  const mx = client();
  const apiUrl = 'https://api.example.org';
  const room = addRoom(mx, 'room', agent, apiUrl);
  addRoom(mx, 'same-deployment', agent, apiUrl);
  const request = vi.spyOn(MindroomTransport.prototype, 'withResponse');
  const { result } = mount(mx, room, { apiUrl, trustedApiUrls: [apiUrl] });
  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    apiUrl,
    PATH,
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  );
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.contexts[0]).toMatchObject({
    key: `hybrid:${apiUrl}|room:${room.roomId}`,
  });
  expect(request.mock.calls[0]?.[1]).toMatchObject({ directTimeoutMs: 8_000, timeoutMs: 30_000 });
  expect(request.mock.calls[0]?.[1].background).not.toBe(true);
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

it('falls back to the current room Matrix carrier when its direct endpoint returns 404', async () => {
  const mx = client();
  const room = addRoom(mx, 'current', agent);
  const primary = deferredResponse();
  send.mockReturnValueOnce(primary.promise);
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValue(Response.json(agents()));
  const { result } = mount(mx, room, { apiUrl: DEPLOYMENT });

  await act(async () => {});
  expect(matrixSend).not.toHaveBeenCalled();
  await act(async () => primary.resolve(new Response(null, { status: 404 })));
  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledTimes(1);
  expect(matrixSend).toHaveBeenCalledExactlyOnceWith(
    PATH,
    expect.objectContaining({ carrier: 'matrix', background: true })
  );
  expect(matrixSend.mock.contexts[0]).toMatchObject({ target: { roomId: room.roomId } });
});

it('only probes one Matrix room per bound router after a shared direct endpoint returns 404', async () => {
  const mx = client();
  const room = addRoom(mx, 'current', agent);
  const other = addRoom(mx, 'other', OTHER_AGENT);
  bindRouter(room, agent);
  bindRouter(other, agent);
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValue(Response.json(agents()));
  const { result } = mount(mx, room, { apiUrl: DEPLOYMENT });

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledTimes(1);
  expect(matrixSend).toHaveBeenCalledTimes(1);
});

it('discovers distinct bound routers behind the same unsupported deployment URL', async () => {
  const mx = client();
  const first = addRoom(mx, 'first', agent);
  const second = addRoom(mx, 'second', OTHER_AGENT);
  bindRouter(first, agent);
  bindRouter(second, OTHER_AGENT);
  send.mockResolvedValueOnce(new Response(null, { status: 404 }));
  const matrixSend = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockResolvedValueOnce(Response.json({ agents: [] }))
    .mockResolvedValueOnce(Response.json(agents()));
  const { result } = mount(mx, addRoom(mx, 'human'), { apiUrl: DEPLOYMENT });

  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledTimes(1);
  expect(matrixSend.mock.contexts).toEqual([
    expect.objectContaining({ target: expect.objectContaining({ roomId: first.roomId }) }),
    expect.objectContaining({ target: expect.objectContaining({ roomId: second.roomId }) }),
  ]);
});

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

it('only probes one room per Matrix installation, even if the representative fails', async () => {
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
  expect(matrixSend).toHaveBeenCalledTimes(2);
  expect(request.mock.contexts[0]).toMatchObject({ key: matrixPeerKey(first.roomId) });
  expect(request.mock.contexts[1]).toMatchObject({ key: matrixPeerKey('!other:example.org') });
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
