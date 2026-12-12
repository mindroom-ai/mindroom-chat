// @vitest-environment jsdom
import { EventEmitter } from 'node:events';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { EventType, RoomStateEvent, type MatrixClient, type Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { deferred, entry, ORIGIN, ROOM_ID, status, testApi } from './fixtures.test.shared';
import { RoomFilesError } from './types';
import { useRoomFiles, useRoomFilesMutations } from './useRoomFiles';

const route = vi.hoisted(() => ({
  pending: false,
  use: vi.fn(),
  transport: { directOrigin: '', hasDirect: true, request: vi.fn() },
}));
vi.mock('../../computer/useRoomMindroomServer', () => ({
  useRoomMindroomServer: (mx: MatrixClient, id: string, enabled: boolean) => {
    route.use(mx, id, enabled);
    return { transport: route.transport, pending: route.pending };
  },
}));

const fixture = () => {
  const events = Object.assign(new EventEmitter(), {
    roomId: ROOM_ID,
    hasEncryptionStateEvent: vi.fn(() => false),
  });
  const makeClient = (userId: string) => ({ getUserId: () => userId }) as unknown as MatrixClient;
  const client = makeClient('@viewer:example.test');
  const room = events as unknown as Room;
  const encrypt = () => {
    events.hasEncryptionStateEvent.mockReturnValue(true);
    events.emit(RoomStateEvent.Events, { getType: () => EventType.RoomEncryption });
  };
  return { room, client, encrypt, makeClient };
};

beforeEach(() => {
  route.pending = false;
  route.transport = {
    hasDirect: true,
    directOrigin: ORIGIN,
    request: vi.fn().mockResolvedValue(status),
  };
  route.use.mockClear();
});
afterEach(cleanup);

it('does not discover or fetch files in a Matrix-encrypted room', () => {
  const { room, client, encrypt } = fixture();
  encrypt();
  const { result } = renderHook(() => useRoomFiles(client, room));
  expect(route.use).toHaveBeenLastCalledWith(client, ROOM_ID, false);
  expect(result.current.state.kind).toBe('encrypted');
  expect(result.current.api).toBeUndefined();
  expect(route.transport.request).not.toHaveBeenCalled();
});

it('waits for discovery and never falls back to Matrix HTTP', async () => {
  const { room, client } = fixture();
  route.pending = true;
  const { result, rerender } = renderHook(() => useRoomFiles(client, room));
  expect(result.current.state.kind).toBe('loading');
  expect(route.transport.request).not.toHaveBeenCalled();
  route.pending = false;
  route.transport.hasDirect = false;
  rerender();
  expect(result.current.state.kind).toBe('unavailable');
  expect(route.transport.request).not.toHaveBeenCalled();
  route.transport.hasDirect = true;
  rerender();
  await waitFor(() => expect(result.current.state).toEqual({ kind: 'ready', status }));
  expect(route.transport.request).toHaveBeenCalledWith(
    expect.stringMatching(/\/status$/),
    expect.objectContaining({ carrier: 'direct' })
  );
});

it.each([
  [404, undefined, 'unavailable'],
  [503, 'encryption_state_unavailable', 'encrypted'],
  [403, 'encrypted_room', 'encrypted'],
  [503, 'room_access_unavailable', 'error'],
  [0, undefined, 'error'],
] as const)('classifies status %s/%s as %s', async (httpStatus, code, kind) => {
  route.transport.request.mockRejectedValueOnce(
    new MindroomServerError('unavailable', httpStatus, { code })
  );
  const { room, client } = fixture();
  const { result } = renderHook(() => useRoomFiles(client, room));
  await waitFor(() => expect(result.current.state.kind).toBe(kind));
  if (kind === 'error') {
    act(result.current.refresh);
    await waitFor(() => expect(result.current.state.kind).toBe('ready'));
  }
});

it.each([
  [503, undefined, { kind: 'ready', status }],
  [0, undefined, { kind: 'ready', status }],
  [401, undefined, { kind: 'error' }],
  [404, undefined, { kind: 'unavailable' }],
  [403, 'encrypted_room', { kind: 'encrypted' }],
] as const)(
  'handles status refresh failure %s/%s after becoming ready',
  async (httpStatus, code, state) => {
    const { room, client } = fixture();
    const { result } = renderHook(() => useRoomFiles(client, room));
    await waitFor(() => expect(result.current.state).toEqual({ kind: 'ready', status }));
    route.transport.request.mockRejectedValueOnce(
      new MindroomServerError('unavailable', httpStatus, { code })
    );

    await act(async () => {
      result.current.refresh();
    });

    expect(route.transport.request).toHaveBeenCalledTimes(2);
    expect(result.current.state).toEqual(state);
  }
);

it.each([
  [403, 'encrypted_room', 'encrypted'],
  [503, 'encryption_state_unavailable', 'encrypted'],
  [403, 'not_joined', 'unavailable'],
] as const)(
  'blocks further requests on %s/%s before the access view updates',
  async (httpStatus, code, kind) => {
    const { room, client } = fixture();
    const { result } = renderHook(() => useRoomFiles(client, room));
    await waitFor(() => expect(result.current.state.kind).toBe('ready'));
    const api = result.current.api!;
    const pending = deferred<typeof status>();
    route.transport.request.mockReturnValueOnce(pending.promise);
    act(result.current.refresh);
    route.transport.request.mockRejectedValueOnce(
      new MindroomServerError('denied', httpStatus, { code })
    );
    const signal = new AbortController().signal;
    await act(async () => {
      const upload = api.upload(new File(['hello'], 'notes.txt'), 'notes.txt', null, signal);
      await expect(upload).rejects.toMatchObject({ code });
      await expect(api.entries(null, null, signal)).rejects.toMatchObject({ code });
      pending.resolve(status);
      await pending.promise;
    });
    expect(route.transport.request).toHaveBeenCalledTimes(3);
    expect(result.current.state.kind).toBe(kind);
  }
);

it('drops the API on an encryption state update and aborts a pending status refresh', async () => {
  const { room, client, encrypt } = fixture();
  const { result } = renderHook(() => useRoomFiles(client, room));
  await waitFor(() => expect(result.current.state.kind).toBe('ready'));
  const api = result.current.api!;
  const { promise, resolve } = deferred<typeof status>();
  route.transport.request.mockReturnValueOnce(promise);
  act(result.current.refresh);
  const pending = route.transport.request.mock.lastCall?.[1] as { signal: AbortSignal };
  act(encrypt);
  expect(pending.signal.aborted).toBe(true);
  await act(async () => {
    resolve(status);
    await promise;
  });
  expect(result.current.state.kind).toBe('encrypted');
  expect(result.current.api).toBeUndefined();
  await act(async () => {
    await expect(api.entries(null, null, new AbortController().signal)).rejects.toMatchObject({
      code: 'encrypted_room',
    });
  });
  expect(route.transport.request).toHaveBeenCalledTimes(2);
});

it('does not let an old origin or account populate the new scope', async () => {
  const { room, client, makeClient } = fixture();
  const { promise, resolve } = deferred<typeof status>();
  route.transport.request.mockReturnValueOnce(promise);
  const { result, rerender } = renderHook(({ mx }) => useRoomFiles(mx, room), {
    initialProps: { mx: client },
  });
  const previous = route.transport.request.mock.lastCall?.[1] as { signal: AbortSignal };
  const readOnly = { ...status, can_write: false };
  route.transport = {
    ...route.transport,
    directOrigin: 'https://second.example.test',
    request: vi.fn().mockResolvedValue(readOnly),
  };
  rerender({ mx: makeClient('@second:example.test') });
  expect(previous.signal.aborted).toBe(true);
  await act(async () => {
    resolve(status);
    await promise;
  });
  expect(result.current.state).toEqual({ kind: 'ready', status: readOnly });
});

it('serializes writes, reconciles a lost response, and blocks stale etags without replay', async () => {
  const api = testApi();
  const refresh = vi.fn();
  const { result } = renderHook(() => useRoomFilesMutations(api, refresh));
  const { promise, reject } = deferred<typeof entry>();
  const first = vi.fn(() => promise);
  const second = vi.fn().mockResolvedValue(entry);
  await act(async () => {
    const running = result.current.mutate(first);
    await expect(result.current.mutate(second)).resolves.toEqual({ kind: 'ignored' });
    reject(new RoomFilesError(0, undefined, undefined, {}, true));
    await expect(running).resolves.toEqual({ kind: 'uncertain' });
  });
  expect(result.current.notice?.kind).toBe('uncertain');
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(first).toHaveBeenCalledTimes(1);
  await act(async () => {
    await result.current.mutate(vi.fn().mockRejectedValue(new RoomFilesError(409, 'stale_etag')));
    await expect(result.current.mutate(second)).resolves.toEqual({ kind: 'ignored' });
  });
  act(result.current.dismissNotice);
  expect(result.current.notice?.kind).toBe('stale');
  expect(second).not.toHaveBeenCalled();
  expect(refresh).toHaveBeenCalledTimes(1);
  act(result.current.reload);
  expect(refresh).toHaveBeenCalledTimes(2);
  expect(result.current.notice).toBeUndefined();
  expect(result.current.disabled).toBe(false);
  expect(second).not.toHaveBeenCalled();
  await act(async () => {
    await expect(result.current.mutate(second)).resolves.toEqual({ kind: 'done' });
  });
  expect(second).toHaveBeenCalledTimes(1);
});

it.each([
  ['uncertain', new RoomFilesError(504, undefined, undefined, {}, true)],
  ['forbidden', new RoomFilesError(403, 'write_forbidden')],
] as const)(
  'handles a prior %s notice during the next successful mutation',
  async (kind, error) => {
    const api = testApi();
    const { result } = renderHook(() => useRoomFilesMutations(api, vi.fn()));
    await act(async () => {
      await result.current.mutate(vi.fn().mockRejectedValue(error));
    });
    expect(result.current.notice?.kind).toBe(kind);
    expect(result.current.disabled).toBe(false);

    const pending = deferred<typeof entry>();
    act(() => void result.current.mutate(() => pending.promise));
    expect(result.current.notice?.kind).toBe(kind === 'uncertain' ? kind : undefined);
    await act(async () => pending.resolve(entry));
    expect(result.current.notice).toBeUndefined();
  }
);
