// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { HTTPError, JoinRule, type MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { JoinRoomPanel } from './JoinAddressPrompt';

vi.mock('../../avatars/RoomAvatar', () => ({ RoomAvatar: () => null }));
vi.mock('../../matrix/hooks/useMediaAuthentication', () => ({
  useMediaAuthentication: () => false,
}));

afterEach(cleanup);

it.each(['re-paste', 'retry'] as const)(
  'recovers a pasted alias after an outage via %s',
  async (action) => {
    const alias = '#knock:example.org';
    const roomId = '!knock:example.org';
    const servers = ['relay.example'];
    const getRoomIdForAlias = vi
      .fn()
      .mockRejectedValueOnce(new HTTPError('Directory unavailable', 503));
    let release = () => {};
    getRoomIdForAlias.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () => resolve({ room_id: roomId, servers });
        })
    );
    const getRoomSummary = vi.fn(async () => ({
      room_id: roomId,
      name: 'Knock only',
      join_rule: JoinRule.Knock,
    }));
    const joinRoom = vi.fn();
    const client = {
      getRoomIdForAlias,
      getRoomSummary,
      joinRoom,
      getUserId: () => '@viewer:example.org',
      getDomain: () => 'example.org',
      getRoom: () => null,
      publicRooms: async () => ({ chunk: [] }),
      on: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as MatrixClient;
    const queryClient = new QueryClient();
    render(
      <QueryClientProvider client={queryClient}>
        <MatrixClientProvider value={client}>
          <MemoryRouter>
            <JoinRoomPanel onOpen={vi.fn()} />
          </MemoryRouter>
        </MatrixClientProvider>
      </QueryClientProvider>
    );
    const search = screen.getByRole('searchbox');
    fireEvent.change(search, { target: { value: alias } });
    await waitFor(() => expect(getRoomIdForAlias).toHaveBeenCalledOnce());
    if (action === 're-paste') {
      fireEvent.change(search, { target: { value: '' } });
      expect(screen.queryByText(alias)).toBeNull();
      fireEvent.change(search, { target: { value: alias } });
    } else {
      const retry = await screen.findByRole('button', { name: 'Retry room info' });
      fireEvent.click(retry);
      fireEvent.click(retry);
      expect(screen.getByRole('button', { name: 'Retry room info' })).toBe(retry);
    }
    await waitFor(() => expect(getRoomIdForAlias.mock.calls).toEqual([[alias], [alias]]));
    expect(screen.queryByRole('button', { name: 'Join' })).toBeNull();
    release();
    expect(await screen.findByRole('button', { name: 'Request to join' })).toBeDefined();
    expect(getRoomSummary).toHaveBeenCalledExactlyOnceWith(roomId, servers);
    expect(getRoomIdForAlias).toHaveBeenCalledTimes(2);
    expect(joinRoom).not.toHaveBeenCalled();
    cleanup();
    queryClient.clear();
  }
);

it.each(['wrong ID', 'null', 'failed'] as const)(
  'treats a %s summary as no preview for a verified pasted alias',
  async (scenario) => {
    const alias = '#verified:example.org';
    const roomId = '!verified:example.org';
    const servers = ['relay.example'];
    const getRoomIdForAlias = vi.fn().mockResolvedValue({ room_id: roomId, servers });
    const getRoomSummary = vi.fn();
    if (scenario === 'failed') getRoomSummary.mockRejectedValue(new HTTPError('Unavailable', 403));
    else
      getRoomSummary.mockResolvedValue(
        scenario === 'null'
          ? null
          : {
              room_id: '!other:example.org',
              name: 'Other room name',
              topic: 'Other room topic',
              avatar_url: 'mxc://example.org/other-avatar',
              join_rule: JoinRule.Knock,
            }
      );
    const mxcUrlToHttp = vi.fn(() => null);
    const joinRoom = vi.fn().mockResolvedValue({});
    const client = {
      getRoomIdForAlias,
      getRoomSummary,
      getHomeserverUrl: () => 'https://example.org',
      mxcUrlToHttp,
      joinRoom,
      getUserId: () => '@viewer:example.org',
      getDomain: () => 'example.org',
      getRoom: () => null,
      publicRooms: async () => ({ chunk: [] }),
      on: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as MatrixClient;
    const queryClient = new QueryClient();
    const { unmount } = render(
      <QueryClientProvider client={queryClient}>
        <MatrixClientProvider value={client}>
          <MemoryRouter>
            <JoinRoomPanel onOpen={vi.fn()} />
          </MemoryRouter>
        </MatrixClientProvider>
      </QueryClientProvider>
    );
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: alias } });
    const join = await screen.findByRole('button', { name: 'Join' });
    expect(screen.getByText(alias)).toBeTruthy();
    expect(screen.queryByText('Other room name')).toBeNull();
    expect(screen.queryByText('Other room topic')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Request to join' })).toBeNull();
    expect(mxcUrlToHttp).not.toHaveBeenCalled();
    fireEvent.click(join);
    await waitFor(() =>
      expect(joinRoom).toHaveBeenCalledExactlyOnceWith(roomId, { viaServers: servers })
    );
    expect(getRoomIdForAlias).toHaveBeenCalledExactlyOnceWith(alias);
    expect(getRoomSummary).toHaveBeenCalledExactlyOnceWith(roomId, servers);
    unmount();
    queryClient.clear();
  }
);

const offlineRoomId = '!offline:example.org';

it.each([offlineRoomId, `https://matrix.to/#/${offlineRoomId}/$event`])(
  'offers Retry, not Join, when a pasted %s has no summary offline',
  async (address) => {
    const getRoomSummary = vi.fn(async () => ({
      room_id: offlineRoomId,
      name: 'Knock only',
      join_rule: JoinRule.Knock,
    }));
    const joinRoom = vi.fn();
    const client = {
      getRoomSummary,
      joinRoom,
      getUserId: () => '@viewer:example.org',
      getDomain: () => 'example.org',
      getRoom: () => null,
      publicRooms: async () => ({ chunk: [] }),
      on: vi.fn(),
      removeListener: vi.fn(),
    } as unknown as MatrixClient;
    const queryClient = new QueryClient();
    onlineManager.setOnline(false);
    try {
      render(
        <QueryClientProvider client={queryClient}>
          <MatrixClientProvider value={client}>
            <MemoryRouter>
              <JoinRoomPanel onOpen={vi.fn()} />
            </MemoryRouter>
          </MatrixClientProvider>
        </QueryClientProvider>
      );
      const search = screen.getByRole('searchbox');
      fireEvent.change(search, { target: { value: address } });
      fireEvent.keyDown(search, { key: 'Enter' });
      await screen.findByText(offlineRoomId);
      expect(screen.queryByRole('button', { name: 'Join' })).toBeNull();
      expect(screen.getByRole('button', { name: 'Retry room info' })).toBeDefined();
      fireEvent.keyDown(search, { key: 'Enter' });
      expect(getRoomSummary).not.toHaveBeenCalled();
      expect(joinRoom).not.toHaveBeenCalled();

      onlineManager.setOnline(true);
      expect(await screen.findByRole('button', { name: 'Request to join' })).toBeDefined();
      expect(screen.queryByRole('button', { name: 'Join' })).toBeNull();
      expect(getRoomSummary).toHaveBeenCalledExactlyOnceWith(offlineRoomId, undefined);
      expect(joinRoom).not.toHaveBeenCalled();
    } finally {
      cleanup();
      queryClient.clear();
      onlineManager.setOnline(true);
    }
  }
);
