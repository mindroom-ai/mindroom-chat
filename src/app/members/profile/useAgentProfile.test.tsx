// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Room } from 'matrix-js-sdk';
import { ClientSessions } from '../../computer/clientSessions';
import { MindroomTransport } from '../../computer/mindroomTransport';
import { HTTP_HELLO_RESPONSE_TYPE } from '../../matrix/matrixHttpProtocol';
import { lazyMatrixHttpCarrier } from '../../matrix/lazyMatrixHttpCarrier';
import {
  setup as setupMatrixHttp,
  roomId as matrixRoomId,
  agent as matrixAgent,
  deviceId,
} from '../../matrix/matrixHttpTransport.testHarness';
import { P2_RESPONSE, P4_RESPONSE } from '../../matrix/matrixHttp.testFixtures';
import { agentProfilePath, useAgentProfile } from './useAgentProfile';

const server = vi.hoisted((): { apiUrl: string | undefined; pending: boolean } => ({
  apiUrl: 'https://mindroom.example',
  pending: false,
}));
const send = vi.hoisted(() => vi.fn<(path: string, init: RequestInit) => Promise<Response>>());

const client = vi.hoisted(() => ({}));
const useAgentMindroomServer = vi.hoisted(() => {
  const routes = new Map<
    string,
    Pick<MindroomTransport, 'key' | 'send' | 'withResponse'> | { key: string; send: typeof send }
  >();
  return vi.fn((..._args: unknown[]) => {
    const key = server.apiUrl;
    const transport = key ? (routes.get(key) ?? { key, send }) : undefined;
    if (transport) routes.set(transport.key, transport);
    return { ...server, transport };
  });
});
vi.mock('../../matrix/hooks/useMatrixClient', () => ({ useMatrixClient: () => client }));
vi.mock('../../computer/useAgentMindroomServer', () => ({
  useAgentMindroomServer,
}));

const AGENT = '@mindroom_helper:x';
const PROFILE = {
  role: 'Plans the week',
  model: { config: 'luna' },
  tools: [{ name: 'shell', display_name: 'Shell', description: 'Runs', category: 'development' }],
};
const membership = { me: 'join', agent: 'join' };
const room = {
  roomId: '!room:x',
  getMyMembership: () => membership.me,
  getMember: () => ({ membership: membership.agent }),
} as unknown as Room;

const open = () => renderHook(() => useAgentProfile(room, AGENT));

beforeEach(() => {
  server.apiUrl = 'https://mindroom.example';
  server.pending = false;
  membership.me = 'join';
  membership.agent = 'join';
  send.mockReset();
  useAgentMindroomServer.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('useAgentProfile', () => {
  it('asks the agent server afresh on every open of the card', async () => {
    send.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(PROFILE))));
    const first = open();
    expect(first.result.current.status).toBe('loading');
    await waitFor(() => expect(first.result.current.status).toBe('ready'));
    expect(useAgentMindroomServer).toHaveBeenCalledWith(client, room.roomId, AGENT, {
      trust: 'room',
    });
    expect(send).toHaveBeenCalledWith(
      '/api/rooms/!room%3Ax/agents/%40mindroom_helper%3Ax/profile',
      expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) })
    );
    expect(agentProfilePath('!a:x', '@b:x')).toBe('/api/rooms/!a%3Ax/agents/%40b%3Ax/profile');
    first.unmount();
    const again = open();
    await waitFor(() => expect(again.result.current.status).toBe('ready'));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'an older server without the route',
      () => Promise.resolve(new Response('{}', { status: 404 })),
    ],
    ['a refused agent', () => Promise.resolve(new Response('{}', { status: 403 }))],
    ['no answer', () => Promise.reject(new Error('offline'))],
  ])('gives none for %s', async (_case, answer) => {
    send.mockImplementation(answer);
    const { result } = open();
    await waitFor(() => expect(result.current.status).toBe('none'));
  });

  it('stops asking when the card closes, and gives none after a stalled ask', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    send.mockImplementation(
      (_path, init) =>
        new Promise((_resolve, reject) => {
          signals.push(init.signal!);
          init.signal!.addEventListener('abort', () => reject(new Error('aborted')));
        })
    );
    const closed = open();
    closed.unmount();
    expect(signals[0]!.aborted).toBe(true);

    const stalled = open();
    expect(stalled.result.current.status).toBe('loading');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(signals[1]!.aborted).toBe(true);
    expect(stalled.result.current.status).toBe('none');
  });

  it('stops loading when a direct profile body stalls after the headers', async () => {
    vi.useFakeTimers();
    const apiUrl = 'https://mindroom.example';
    const fetchProfile = vi.fn(async (url: RequestInfo | URL) =>
      String(url).endsWith('/api/client-sessions')
        ? Response.json({ session_token: 'session', expires_at: Date.now() / 1000 + 3600 })
        : new Response(new ReadableStream({}))
    );
    const sessions = new ClientSessions({
      apiUrl,
      getOpenIdToken: async () => ({
        access_token: 'fixture',
        token_type: 'Bearer',
        matrix_server_name: 'example.org',
        expires_in: 60,
      }),
      request: fetchProfile,
    });
    const transport = new MindroomTransport(apiUrl, apiUrl, sessions);
    useAgentMindroomServer.mockReturnValue({ apiUrl, pending: false, transport });
    try {
      const { result } = open();
      await act(async () => vi.advanceTimersByTimeAsync(0));
      expect(fetchProfile).toHaveBeenCalledTimes(2);
      expect(result.current.status).toBe('loading');
      await act(async () => vi.advanceTimersByTimeAsync(8_000));
      expect(result.current.status).toBe('none');
    } finally {
      useAgentMindroomServer.mockReset();
    }
  });

  it('allows a slow Matrix hello and exchange after the 8s direct timeout', async () => {
    vi.useFakeTimers();
    const apiUrl = 'https://mindroom.example';
    const fetchProfile = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith('/api/client-sessions/health'))
        return Response.json({ status: 'ok', service: 'mindroom' });
      if (String(url).endsWith('/api/client-sessions'))
        return Response.json({ session_token: 'session', expires_at: Date.now() / 1000 + 3600 });
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
      });
    });
    const sessions = new ClientSessions({
      apiUrl,
      request: fetchProfile,
      getOpenIdToken: async () => ({
        access_token: 'fixture',
        token_type: 'Bearer',
        matrix_server_name: 'example.org',
        expires_in: 60,
      }),
    });
    const peer = setupMatrixHttp();
    peer.onHello.mockImplementation((request) => {
      setTimeout(
        () =>
          peer.emit(HTTP_HELLO_RESPONSE_TYPE, {
            ...P2_RESPONSE,
            request_id: request.request_id,
          }),
        10_000
      );
    });
    peer.onHttp.mockImplementation((request) => {
      setTimeout(
        () =>
          peer.reply(request, {
            ...P4_RESPONSE,
            body_b64: btoa(JSON.stringify(PROFILE)),
          }),
        12_000
      );
    });
    const transport = new MindroomTransport(
      apiUrl,
      apiUrl,
      sessions,
      lazyMatrixHttpCarrier(peer.mx, {
        scope: 'agent',
        roomId: matrixRoomId,
        agentUserId: matrixAgent,
        hintedDeviceId: deviceId,
      })
    );
    useAgentMindroomServer.mockReturnValue({ apiUrl, pending: false, transport });
    try {
      const { result } = renderHook(() =>
        useAgentProfile({ ...room, roomId: matrixRoomId } as Room, matrixAgent)
      );
      await act(async () => vi.advanceTimersByTimeAsync(7_999));
      expect(result.current.status).toBe('loading');
      expect(peer.onHello).not.toHaveBeenCalled();
      const profileSignal = fetchProfile.mock.calls.find(([url]) =>
        String(url).endsWith('/profile')
      )?.[1]?.signal;
      expect(profileSignal?.aborted).toBe(false);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await vi.dynamicImportSettled();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(result.current.status).toBe('loading');
      expect(profileSignal?.aborted).toBe(true);
      expect(peer.onHello).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(peer.onHttp).toHaveBeenCalledOnce();
      expect(peer.requests[0]?.timeout_ms).toBe(30_000);
      await act(async () => vi.advanceTimersByTimeAsync(12_000));
      expect(result.current.status).toBe('ready');
    } finally {
      transport.dispose();
      useAgentMindroomServer.mockReset();
    }
  });

  it('hides the profile at once when either side leaves or the server is no longer trusted', async () => {
    send.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(PROFILE))));
    const { result, rerender } = open();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    membership.agent = 'leave';
    rerender();
    expect(result.current.status).toBe('none');
    membership.agent = 'join';
    membership.me = 'ban';
    rerender();
    expect(result.current.status).toBe('none');
    membership.me = 'join';
    server.apiUrl = undefined;
    rerender();
    expect(result.current.status).toBe('none');
    // Another trusted server: the answer of the first one is not shown for it.
    server.apiUrl = 'https://other.example';
    rerender();
    expect(result.current.status).toBe('loading');
  });

  it('shows a profile again only once a fresh ask for the same key answers', async () => {
    send.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(PROFILE))));
    const { result, rerender } = open();
    await waitFor(() => expect(result.current.status).toBe('ready'));
    const asked = send.mock.calls.length;
    let refuse = () => {};
    send.mockImplementation(
      () =>
        new Promise((resolve) => {
          refuse = () => resolve(new Response('{}', { status: 403 }));
        })
    );
    membership.agent = 'leave';
    rerender();
    membership.agent = 'join';
    rerender();
    expect(result.current.status).toBe('loading');
    await waitFor(() => expect(send.mock.calls.length).toBeGreaterThan(asked));
    expect(result.current.status).toBe('loading');
    await act(async () => refuse());
    expect(result.current.status).toBe('none');
  });

  it('gives none while the server lookup is still open after the same wait', async () => {
    vi.useFakeTimers();
    server.pending = true;
    const { result, rerender } = open();
    expect(result.current.status).toBe('loading');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(result.current.status).toBe('none');
    expect(send).not.toHaveBeenCalled();
    send.mockImplementation(() => Promise.resolve(new Response(JSON.stringify(PROFILE))));
    server.pending = false;
    rerender();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(result.current.status).toBe('ready');
  });

  it('asks nothing while Chat may ask no server', () => {
    server.apiUrl = undefined;
    expect(open().result.current.status).toBe('none');
    expect(send).not.toHaveBeenCalled();
  });
});
