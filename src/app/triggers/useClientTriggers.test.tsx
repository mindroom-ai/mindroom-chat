// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createClient, MatrixEvent, Room, RoomEvent, RoomStateEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { MINDROOM_SERVER_EVENT } from '../computer/agentServer';
import { ClientConfigProvider } from '../config/useClientConfig';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { useAllRoomTriggers } from './useClientTriggers';
import { useRoomTriggers } from './useRoomTriggers';
import { triggerRowJson } from './useRoomTriggers.test.shared';

const send = vi.hoisted(() => vi.fn<(apiUrl: string, path: string) => Response>());
vi.mock('../computer/clientSessions', () => ({
  clientSessions: (_mx: unknown, apiUrl: string) => ({
    send: async (path: string) => send(apiUrl, path),
  }),
}));
const binding = vi.hoisted(() => ({ read: vi.fn<() => Promise<boolean>>() }));
vi.mock('../matrix/openidAudience', () => ({ readOpenIdBinding: binding.read }));

const primary = 'https://primary.example.org';
const secondary = 'https://secondary.example.org';
const viewer = '@alice:example.org';
const agent = '@mindroom_helper:example.org';
const createMatrixClient = (userId = viewer) =>
  createClient({ baseUrl: 'https://example.org', userId });
const makeRoom = (mx: ReturnType<typeof createMatrixClient>, id: string, url?: string) => {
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
    state('m.room.member', { membership: 'join' }),
    ...(url ? [state(MINDROOM_SERVER_EVENT, { api_origin: url })] : []),
  ]);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.MyMembership, RoomStateEvent.Events]);
  return room;
};

it('shares server requests, only attributes routed rooms, and never carries old account rows over', async () => {
  const queryClient = new QueryClient();
  let mx = createMatrixClient();
  const a = makeRoom(mx, '!a:example.org');
  const b = makeRoom(mx, '!b:example.org', secondary);
  const c = makeRoom(mx, '!c:example.org', 'https://untrusted.example.org');
  const row = (room: Room, id: string) => [
    triggerRowJson({ target_room_id: room.roomId, trigger_id: id }),
  ];
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider
          value={{ mindroom: { computers: { apiUrl: primary, trustedApiUrls: [secondary] } } }}
        >
          {children}
        </ClientConfigProvider>
      </MatrixClientProvider>
    </QueryClientProvider>
  );
  let resolveBinding: (value: boolean) => void = () => undefined;
  binding.read.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveBinding = resolve;
    })
  );
  send.mockImplementation(
    (url) =>
      new Response(
        JSON.stringify({
          rooms:
            url === primary
              ? {
                  [a.roomId]: row(a, 'primary'),
                  [b.roomId]: row(b, 'wrong'),
                  [c.roomId]: row(c, 'deployment'),
                }
              : {
                  [a.roomId]: row(a, 'wrong'),
                  [b.roomId]: row(b, 'secondary'),
                  '!unjoined:example.org': row(c, 'wrong'),
                },
        })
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
  expect(all.result.current.get(a.roomId)?.[0]?.triggerId).toBe('primary');
  expect(all.result.current.get(b.roomId)?.[0]?.triggerId).toBe('secondary');
  expect(all.result.current.get(c.roomId)?.[0]?.triggerId).toBe('deployment');
  expect(single.result.current.triggers).toBe(all.result.current.get(a.roomId));
  expect(b.loadMembersIfNeeded).not.toHaveBeenCalled();
  expect(c.loadMembersIfNeeded).not.toHaveBeenCalled();

  act(() => b.updateMyMembership('leave'));
  await waitFor(() => expect(all.result.current.has(b.roomId)).toBe(false));
  single.unmount();
  mx = createMatrixClient('@bob:example.org');
  makeRoom(mx, a.roomId);
  binding.read.mockResolvedValueOnce(false);
  send.mockImplementation(
    () => new Response(JSON.stringify({ rooms: { [a.roomId]: row(a, 'new-account') } }))
  );
  all.rerender();
  expect(all.result.current.size).toBe(0);
  await waitFor(() => expect(all.result.current.get(a.roomId)?.[0]?.triggerId).toBe('new-account'));
});
