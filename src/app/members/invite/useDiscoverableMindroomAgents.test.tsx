// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import { createClient, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MINDROOM_SERVER_EVENT } from '../../computer/agentServer';
import { getComputerServicePreferenceAtom } from '../../computer/computerServiceSettings';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { disposeMindroomTransports } from '../../computer/mindroomTransportLifecycle';
import { ClientConfigProvider, type ClientConfig } from '../../config/useClientConfig';
import { matrixPeerKey, type MindroomRequestInit } from '../../lib/mindroomHttp';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { P4_RESPONSE } from '../../matrix/matrixHttp.testFixtures';
import { MatrixHttpCarrier } from '../../matrix/matrixHttpTransport';
import { agent, setup as setupMatrixHttp } from '../../matrix/matrixHttpTransport.testHarness';
import { readOpenIdBinding } from '../../matrix/openidAudience';
import { useDiscoverableMindroomAgents } from './useDiscoverableMindroomAgents';

const VIEWER = '@alice:example.org';
const HELPER = '@helper:example.org';
const TEAM = '@support:example.org';
const DEPLOYMENT = 'https://deployment.example.org';
const PERSONAL = 'https://personal.example.org';
const PUBLISHED = 'https://published.example.org';
const PATH = '/api/client/agents';
const send = vi.hoisted(() =>
  vi.fn<(origin: string, path: string, init: MindroomRequestInit) => Promise<Response>>()
);
vi.mock('../../computer/clientSessions', () => ({
  clientSessions: (_mx: MatrixClient, origin: string) => ({
    send: (path: string, init: MindroomRequestInit) => send(origin, path, init),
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
const client = () => createClient({ baseUrl: 'https://example.org', userId: VIEWER });
const addRoom = (mx: MatrixClient, name: string, carrier = false, origin?: string) => {
  const room = new Room(`!${name}:example.org`, mx, VIEWER);
  const event = (type: string, sender: string, content: Record<string, unknown>) =>
    new MatrixEvent({ type, state_key: sender, sender, content, room_id: room.roomId });
  room.currentState.setStateEvents([
    ...[VIEWER, ...(carrier ? [agent] : [])].map((id) =>
      event('m.room.member', id, { membership: 'join' })
    ),
    ...(origin ? [event(MINDROOM_SERVER_EVENT, agent, { api_origin: origin })] : []),
  ]);
  room.updateMyMembership('join');
  vi.spyOn(room, 'membersLoaded').mockReturnValue(true);
  vi.spyOn(room, 'loadMembersIfNeeded').mockResolvedValue(true);
  mx.store.storeRoom(room);
  return room;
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
    <Provider store={store}>
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider value={config}>{children}</ClientConfigProvider>
      </MatrixClientProvider>
    </Provider>
  );
  return renderHook(useDiscoverableMindroomAgents, { initialProps: room, wrapper });
};

beforeEach(() => {
  vi.mocked(readOpenIdBinding).mockResolvedValue(true);
  send.mockReset().mockImplementation(async () => Response.json(agents()));
});

afterEach(() => {
  cleanup();
  clients.forEach(disposeMindroomTransports);
  clients.clear();
  vi.restoreAllMocks();
  localStorage.clear();
});

it('queries a hybrid room backend only once when it matches the deployment URL', async () => {
  const mx = client();
  const apiUrl = 'https://api.example.org';
  const room = addRoom(mx, 'room', true, apiUrl);
  const request = vi.spyOn(MindroomTransport.prototype, 'withResponse');
  const { result } = mount(mx, room, { apiUrl, trustedApiUrls: [apiUrl] });
  await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledExactlyOnceWith(
    apiUrl,
    PATH,
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  );
  expect(request.mock.contexts[0]).toMatchObject({
    key: `hybrid:${apiUrl}|room:${room.roomId}`,
  });
  expect(request.mock.calls[0]?.[1].timeoutMs).toBe(8000);
  expect(request.mock.calls[0]?.[1].background).not.toBe(true);
});

it.each([true, false])(
  'reads over Matrix HTTP with a carrier in the current room: %s',
  async (current) => {
    const { mx, onHttp, reply } = setupMatrixHttp();
    vi.mocked(mx.getRoom).mockRestore();
    const carrier = addRoom(mx, 'carrier', true);
    const room = current ? carrier : addRoom(mx, 'human');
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

it.each([404, 503])(
  'probes cross-room routes one at a time and stops at an empty 200 after %s',
  async (status) => {
    const mx = client();
    const first = addRoom(mx, 'first', true);
    const second = addRoom(mx, 'second', true);
    addRoom(mx, 'not-needed', true);
    const firstReply = deferredResponse();
    const matrixSend = vi
      .spyOn(MatrixHttpCarrier.prototype, 'send')
      .mockReturnValueOnce(firstReply.promise)
      .mockResolvedValueOnce(Response.json({ agents: [] }))
      .mockImplementation(async () => Response.json(agents()));
    const request = vi.spyOn(MindroomTransport.prototype, 'withResponse');
    const { result } = mount(mx, addRoom(mx, 'human'));
    await waitFor(() => expect(matrixSend).toHaveBeenCalled());
    expect(request).toHaveBeenCalledTimes(1);

    await act(async () => firstReply.resolve(new Response(null, { status })));
    await waitFor(() => expect(matrixSend).toHaveBeenCalledTimes(2));
    expect(
      matrixSend.mock.calls.map(([path, init]) => [path, init?.method, init?.background])
    ).toEqual([
      [PATH, 'GET', true],
      [PATH, 'GET', true],
    ]);
    expect(request.mock.contexts).toEqual([
      expect.objectContaining({ key: matrixPeerKey(first.roomId) }),
      expect.objectContaining({ key: matrixPeerKey(second.roomId) }),
    ]);
    expect(result.current.size).toBe(0);
  }
);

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
    addRoom(mx, 'publisher', true, PUBLISHED);
    addRoom(mx, 'untrusted', true, PERSONAL);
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
    if (failure === 'missing agents array') return;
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
  expect(send).toHaveBeenCalledTimes(1);
  first.unmount();
  expect(send.mock.calls[0]?.[2].signal?.aborted).toBe(false);
  await act(async () => answer.resolve(Response.json(agents())));
  expect(second.result.current).toEqual(new Set([HELPER]));
  second.unmount();
  const cached = mount(mx, room, config);
  await waitFor(() => expect(cached.result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledTimes(1);
  cached.unmount();
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 30_000);
  const expired = mount(mx, room, config);
  await waitFor(() => expect(expired.result.current).toEqual(new Set([HELPER])));
  expect(send).toHaveBeenCalledTimes(2);
});

it.each(['room', 'viewer'])(
  'aborts and discards a late answer when the %s changes',
  async (switching) => {
    const mx = client();
    const room = addRoom(mx, 'first');
    const answer = deferredResponse();
    send.mockReturnValueOnce(answer.promise);
    const { result, rerender } = mount(mx, room, { apiUrl: DEPLOYMENT });
    const signal = send.mock.calls[0]?.[2].signal;
    if (switching === 'viewer') vi.spyOn(mx, 'getUserId').mockReturnValue('@bob:example.org');
    rerender(switching === 'room' ? addRoom(mx, 'second') : room);
    expect(signal?.aborted).toBe(true);
    await waitFor(() => expect(result.current).toEqual(new Set([HELPER])));
    await act(async () => answer.resolve(Response.json(agents(TEAM))));
    expect(result.current).toEqual(new Set([HELPER]));
  }
);
