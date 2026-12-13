// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { directMindroomTransport, mindroomTransport } from '../../computer/mindroomTransport';
import { MindroomServerError } from '../../lib/mindroomRequestError';
import { markClientClosed } from '../../matrix/client/closeClient';
import { MatrixClientProvider } from '../../matrix/hooks/useMatrixClient';
import { MatrixHttpCarrier } from '../../matrix/matrixHttpTransport';
import * as openidAudience from '../../matrix/openidAudience';
import { fetchClientTriggers } from '../../triggers/roomTriggersApi';
import { makeUiRoom } from '../../ui-actions/testUtils';
import { matrixRoute, reminder } from './__tests__/fixtures';
import {
  useCreateReminder,
  useRemindersAvailability,
  useRemindersList,
  useRemindersRoute,
  useUpdateReminder,
} from './useReminders';

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function fixture(provider = true) {
  const { mx } = makeUiRoom();
  const client = new QueryClient();
  const { route, send } = matrixRoute();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <MatrixClientProvider value={mx}>
      {provider ? <QueryClientProvider client={client}>{children}</QueryClientProvider> : children}
    </MatrixClientProvider>
  );
  return { mx, client, route, send, wrapper };
}

it.each([403, 404, 405])(
  'shares and caches an unsupported %i probe with no retry or console noise',
  async (status) => {
    const { route, send, wrapper, client } = fixture();
    const logger = vi.spyOn(console, 'error');
    send.mockResolvedValue(new Response(null, { status }));
    const first = renderHook(() => useRemindersAvailability(route), { wrapper });
    const second = renderHook(() => useRemindersAvailability(route), { wrapper });
    await waitFor(() => expect(first.result.current).toBe('unsupported'));
    expect(second.result.current).toBe('unsupported');
    first.unmount();
    second.unmount();
    expect(renderHook(() => useRemindersAvailability(route), { wrapper }).result.current).toBe(
      'unsupported'
    );
    expect(client.getQueryCache().getAll()[0]?.state.status).toBe('success');
    expect(send).toHaveBeenCalledTimes(1);
    expect(logger).not.toHaveBeenCalled();
  }
);

const probeOrigin = 'https://api.example.org';
const earlierOrigin = 'https://a.example.org';
const sessionsPath = '/api/client-sessions';
const healthPath = `${sessionsPath}/health`;
const triggersPath = '/api/client/triggers';
const remindersPath = '/api/reminders?limit=1';

function directProbeFixture(matrixStatus?: number) {
  const { mx, client, wrapper } = fixture();
  onTestFinished(() => markClientClosed(mx));
  const signIn = vi.spyOn(openidAudience, 'requestAudienceOpenIdToken').mockResolvedValue({
    access_token: 'fixture-openid',
    token_type: 'Bearer',
    matrix_server_name: 'example.org',
    expires_in: 60,
  });
  const signInReply = vi.fn(() =>
    Response.json({ session_token: 'fixture', expires_at: Date.now() / 1000 + 3600 })
  );
  const probeEarlier = vi.fn(() => new Response(null, { status: 200 }));
  const probeDirect = vi.fn<() => Response | Promise<Response>>(
    () => new Response(null, { status: 200 })
  );
  const fetchDirect = vi.fn<typeof fetch>(async (input) => {
    const { origin, pathname, search } = new URL(String(input));
    const path = pathname + search;
    if (path === sessionsPath) return signInReply();
    if (path === healthPath) return Response.json({ status: 'ok', service: 'mindroom' });
    if (path === triggersPath) return Response.json({ rooms: {} });
    if (path === remindersPath) return origin === earlierOrigin ? probeEarlier() : probeDirect();
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal('fetch', fetchDirect);
  const sendMatrix = vi
    .spyOn(MatrixHttpCarrier.prototype, 'send')
    .mockImplementation(async () => new Response(null, { status: matrixStatus ?? 500 }));
  const sibling = directMindroomTransport(mx, probeOrigin)!;
  const route =
    matrixStatus === undefined
      ? sibling
      : mindroomTransport(mx, {
          directOrigin: probeOrigin,
          matrix: { scope: 'room', roomId: reminder.room_id },
        });
  const readTriggers = () =>
    fetchClientTriggers(sibling, new AbortController().signal, { skipDirectWhenDown: true });
  return {
    client,
    wrapper,
    route,
    signIn,
    signInReply,
    sibling,
    earlier: directMindroomTransport(mx, earlierOrigin)!,
    probeEarlier,
    probeDirect,
    fetchDirect,
    sendMatrix,
    readTriggers,
  };
}

it.each([
  { carrier: 'direct only', matrixStatus: undefined, availability: undefined },
  { carrier: 'hybrid (Matrix 404)', matrixStatus: 404, availability: 'unsupported' },
  { carrier: 'hybrid (Matrix 200)', matrixStatus: 200, availability: 'available' },
])(
  'keeps sibling direct reads working when a $carrier probe fails CORS',
  async ({ matrixStatus, availability }) => {
    const { client, wrapper, route, signIn, probeDirect, fetchDirect, sendMatrix, readTriggers } =
      directProbeFixture(matrixStatus);
    probeDirect.mockImplementation(() => {
      throw new TypeError('Failed to fetch');
    });
    await expect(readTriggers()).resolves.toEqual({});

    const { result } = renderHook(() => useRemindersAvailability(route), { wrapper });
    if (matrixStatus === undefined) {
      await waitFor(() =>
        expect(client.getQueryCache().getAll()[0]?.state).toMatchObject({
          status: 'error',
          error: { kind: 'network' },
        })
      );
    } else {
      await waitFor(() => expect(result.current).toBe(availability));
    }
    expect(result.current).toBe(availability);
    await expect(readTriggers()).resolves.toEqual({});
    expect(signIn).toHaveBeenCalledOnce();
    const probeRequests =
      matrixStatus === undefined ? [remindersPath] : [healthPath, remindersPath];
    expect(fetchDirect.mock.calls.map(([input]) => String(input))).toEqual(
      [sessionsPath, triggersPath, ...probeRequests, triggersPath].map(
        (path) => `${probeOrigin}${path}`
      )
    );
    if (matrixStatus === undefined) {
      expect(sendMatrix).not.toHaveBeenCalled();
    } else {
      expect(sendMatrix).toHaveBeenCalledExactlyOnceWith(
        remindersPath,
        expect.objectContaining({ method: 'GET', carrier: 'matrix' })
      );
    }
  }
);

it('falls back to Matrix on direct sign-in 403 without backing off sibling direct reads', async () => {
  const { route, wrapper, signInReply, probeDirect, sendMatrix, readTriggers } =
    directProbeFixture(200);
  signInReply.mockReturnValueOnce(new Response(null, { status: 403 }));
  const { result } = renderHook(() => useRemindersAvailability(route), { wrapper });
  await waitFor(() => expect(result.current).toBe('available'));
  expect(signInReply).toHaveBeenCalledOnce();
  expect(probeDirect).not.toHaveBeenCalled();
  expect(sendMatrix).toHaveBeenCalledExactlyOnceWith(
    remindersPath,
    expect.objectContaining({ method: 'GET', carrier: 'matrix' })
  );

  await expect(readTriggers()).resolves.toEqual({});
  expect(signInReply).toHaveBeenCalledTimes(2);
});

it('treats a direct reminder endpoint 403 as unsupported without Matrix fallback', async () => {
  const { route, wrapper, signInReply, probeDirect, sendMatrix } = directProbeFixture(200);
  probeDirect.mockReturnValueOnce(new Response(null, { status: 403 }));
  const { result } = renderHook(() => useRemindersAvailability(route), { wrapper });
  await waitFor(() => expect(result.current).toBe('unsupported'));
  expect(signInReply).toHaveBeenCalledOnce();
  expect(probeDirect).toHaveBeenCalledOnce();
  expect(sendMatrix).not.toHaveBeenCalled();
});

it('retains the working Matrix-only sibling for mounted and reopened consumers', async () => {
  vi.useFakeTimers();
  const { route: roomA, send: sendA, wrapper } = fixture();
  const { route: roomB, send: sendB } = matrixRoute('matrix-peer:!sibling:example.org');
  const candidates = [roomA, roomB];
  sendA.mockRejectedValue(new MindroomServerError('No trusted Matrix HTTP peer answered', 0));
  sendB.mockResolvedValue(new Response(null, { status: 200 }));

  const activity = renderHook(() => useRemindersRoute(candidates), { wrapper });
  expect(activity.result.current.checking).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(20));
  expect(activity.result.current).toEqual({
    route: roomB,
    availability: 'available',
    checking: false,
  });
  expect(sendA).toHaveBeenCalledOnce();
  expect(sendB).toHaveBeenCalledOnce();

  const menu = renderHook(() => useRemindersRoute(candidates), { wrapper });
  expect(menu.result.current).toEqual({ route: roomB, availability: 'available', checking: false });
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  expect(sendA).toHaveBeenCalledOnce();
  expect(sendB).toHaveBeenCalledOnce();
  activity.unmount();
  menu.unmount();

  const reopened = renderHook(() => useRemindersRoute(candidates), { wrapper });
  expect(reopened.result.current).toEqual({
    route: roomB,
    availability: 'available',
    checking: false,
  });
  expect(sendA).toHaveBeenCalledOnce();
  expect(sendB).toHaveBeenCalledOnce();
});

it('switches to a healthy Matrix-only sibling when a previously available room fails', async () => {
  vi.useFakeTimers();
  const { client, route: roomA, send: sendA, wrapper } = fixture();
  const { route: roomB, send: sendB } = matrixRoute('matrix-peer:!sibling:example.org');
  const candidates = [roomA, roomB];
  sendA
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockRejectedValue(new MindroomServerError('No trusted Matrix HTTP peer answered', 0));
  sendB.mockResolvedValue(new Response(null, { status: 200 }));

  const { result } = renderHook(() => useRemindersRoute(candidates), { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(20));
  expect(result.current).toEqual({ route: roomA, availability: 'available', checking: false });
  expect(sendA).toHaveBeenCalledOnce();
  expect(sendB).not.toHaveBeenCalled();

  await act(async () => {
    await client.invalidateQueries({ queryKey: ['reminders'] });
    await vi.advanceTimersByTimeAsync(20);
  });
  expect(sendB).toHaveBeenCalledOnce();
  expect(result.current).toEqual({ route: roomB, availability: 'available', checking: false });

  await act(() => vi.advanceTimersByTimeAsync(31_000));
  expect(sendA).toHaveBeenCalledTimes(2);
  expect(sendB).toHaveBeenCalledOnce();
});

it('does not try sibling carriers after a Matrix-only backend confirms it lacks reminders', async () => {
  const { route: roomA, send: sendA, wrapper } = fixture();
  const { route: roomB, send: sendB } = matrixRoute('matrix-peer:!sibling:example.org');
  sendA.mockResolvedValue(new Response(null, { status: 404 }));
  const { result } = renderHook(() => useRemindersRoute([roomA, roomB]), { wrapper });
  await waitFor(() =>
    expect(result.current).toEqual({ route: roomA, availability: 'unsupported', checking: false })
  );
  expect(sendA).toHaveBeenCalledOnce();
  expect(sendB).not.toHaveBeenCalled();
});

it('falls through a direct 404 without showing unsupported while the next origin is pending', async () => {
  const { earlier, sibling, wrapper, probeEarlier, probeDirect } = directProbeFixture();
  probeEarlier.mockReturnValueOnce(new Response(null, { status: 404 }));
  let reply!: (response: Response) => void;
  probeDirect.mockReturnValueOnce(
    new Promise((resolve) => {
      reply = resolve;
    })
  );
  const seen = new Set<ReturnType<typeof useRemindersRoute>['availability']>();
  const { result } = renderHook(
    () => {
      const selection = useRemindersRoute([earlier, sibling]);
      seen.add(selection.availability);
      return selection;
    },
    { wrapper }
  );

  await waitFor(() => expect(probeDirect).toHaveBeenCalledOnce());
  expect(result.current).toEqual({ route: sibling, availability: undefined, checking: true });
  reply(new Response(null, { status: 200 }));
  await waitFor(() =>
    expect(result.current).toEqual({ route: sibling, availability: 'available', checking: false })
  );
  expect(seen).not.toContain('unsupported');
});

it.each([
  { first: 404, second: 404, availability: 'unsupported', firstCalls: 1 },
  { first: 503, second: 404, availability: undefined, firstCalls: 2 },
  { first: 503, second: 200, availability: 'available', firstCalls: 1 },
])(
  'selects $availability after $first/$second, with $firstCalls total probes of the first origin at 31s',
  async ({ first, second, availability, firstCalls }) => {
    vi.useFakeTimers();
    const { earlier, sibling, wrapper, probeEarlier, probeDirect } = directProbeFixture();
    probeEarlier.mockImplementation(() => new Response(null, { status: first }));
    probeDirect.mockReturnValueOnce(new Response(null, { status: second }));
    const { result } = renderHook(() => useRemindersRoute([earlier, sibling]), { wrapper });
    const selection = { route: second === 200 ? sibling : earlier, availability, checking: false };

    await act(() => vi.advanceTimersByTimeAsync(20));
    expect(result.current).toEqual(selection);
    expect(probeEarlier).toHaveBeenCalledOnce();
    expect(probeDirect).toHaveBeenCalledOnce();
    await act(() => vi.advanceTimersByTimeAsync(30_980));
    expect(result.current).toEqual(selection);
    expect(probeEarlier).toHaveBeenCalledTimes(firstCalls);
    expect(probeDirect).toHaveBeenCalledOnce();
  }
);

it.each([200, 404, 503])(
  'rechecks the menu backend first when Activity opens after the probes expire (response: %i)',
  async (status) => {
    vi.useFakeTimers();
    const { client, earlier, sibling, wrapper, probeEarlier, probeDirect } = directProbeFixture();
    probeEarlier.mockReturnValueOnce(new Response(null, { status: 503 }));
    const candidates = [earlier, sibling];
    const menu = renderHook(() => useRemindersRoute(candidates), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(20));
    expect(menu.result.current).toEqual({
      route: sibling,
      availability: 'available',
      checking: false,
    });
    expect(probeEarlier).toHaveBeenCalledOnce();
    menu.unmount();

    await act(() => vi.advanceTimersByTimeAsync(5 * 60_000 + 1));
    expect(client.getQueryCache().findAll({ queryKey: ['reminders'] })).toEqual([]);
    probeDirect.mockReturnValueOnce(new Response(null, { status }));

    const activity = renderHook(() => useRemindersRoute(candidates), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(20));
    expect(activity.result.current).toEqual({
      route: status === 404 ? earlier : sibling,
      availability: status === 503 ? undefined : 'available',
      checking: false,
    });
    expect(probeDirect).toHaveBeenCalledTimes(2);
    expect(probeEarlier).toHaveBeenCalledTimes(status === 404 ? 2 : 1);
  }
);

it('does not pin a backend from a standalone availability probe', async () => {
  vi.useFakeTimers();
  const { client, earlier, sibling, wrapper, probeEarlier, probeDirect } = directProbeFixture();
  const probe = renderHook(() => useRemindersAvailability(sibling), { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(20));
  expect(probe.result.current).toBe('available');
  probe.unmount();
  // A fresh cached success would win even without a pin.
  client.removeQueries({ queryKey: ['reminders'] });

  const { result } = renderHook(() => useRemindersRoute([earlier, sibling]), { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(20));
  expect(result.current).toEqual({ route: earlier, availability: 'available', checking: false });
  expect(probeEarlier).toHaveBeenCalledOnce();
  expect(probeDirect).toHaveBeenCalledOnce();
});

it('keeps a confirmed origin on a transient refetch error without probing another origin', async () => {
  vi.useFakeTimers();
  const { client, earlier, sibling, wrapper, probeEarlier, probeDirect } = directProbeFixture();
  probeEarlier
    .mockReturnValueOnce(new Response(null, { status: 200 }))
    .mockReturnValueOnce(new Response(null, { status: 503 }));
  const { result } = renderHook(() => useRemindersRoute([earlier, sibling]), { wrapper });
  const selection = { route: earlier, availability: 'available', checking: false };

  await act(() => vi.advanceTimersByTimeAsync(20));
  expect(result.current).toEqual(selection);
  await act(async () => {
    await client.invalidateQueries({ queryKey: ['reminders'] });
    await vi.advanceTimersByTimeAsync(20);
  });
  expect(result.current).toEqual(selection);
  expect(probeEarlier).toHaveBeenCalledTimes(2);
  expect(probeDirect).not.toHaveBeenCalled();
});

it.each([
  { matrixStatus: 200, finalAvailability: 'available', queryStatus: 'success' },
  { matrixStatus: 404, finalAvailability: 'unsupported', queryStatus: 'success' },
  { matrixStatus: 503, finalAvailability: undefined, queryStatus: 'error' },
])(
  'starts a separate hybrid probe after a direct sign-in 403 (Matrix $matrixStatus)',
  async ({ matrixStatus, finalAvailability, queryStatus }) => {
    const { client, route, sibling, wrapper, signInReply, sendMatrix } =
      directProbeFixture(matrixStatus);
    signInReply.mockImplementation(() => new Response(null, { status: 403 }));
    const { result, rerender } = renderHook((transport) => useRemindersAvailability(transport), {
      initialProps: sibling,
      wrapper,
    });
    const cachedProbe = (key: string) =>
      client
        .getQueryCache()
        .getAll()
        .find((query) => query.queryKey.at(-2) === key)?.state;
    await waitFor(() => expect(result.current).toBe('unsupported'));
    expect(cachedProbe(sibling.key)?.data).toBe('unsupported');
    expect(sendMatrix).not.toHaveBeenCalled();

    rerender(route);
    await waitFor(() => {
      expect(cachedProbe(route.key)).toMatchObject({ status: queryStatus, fetchStatus: 'idle' });
      expect(result.current).toBe(finalAvailability);
    });
    rerender(route);
    expect(cachedProbe(sibling.key)?.data).toBe('unsupported');
    expect(sendMatrix).toHaveBeenCalledOnce();
    expect(signInReply).toHaveBeenCalledTimes(2);
  }
);

it.each([false, true])(
  'switches fresh direct availability to a hybrid without flicker or a second probe (earlier origin: %s)',
  async (withEarlier) => {
    vi.useFakeTimers();
    const { client, route, sibling, earlier, wrapper, probeEarlier, probeDirect, sendMatrix } =
      directProbeFixture(200);
    const probeState = (key: string) =>
      client
        .getQueryCache()
        .getAll()
        .find((query) => query.queryKey.at(-2) === key)?.state;
    const direct = renderHook(() => useRemindersAvailability(sibling), { wrapper });
    await act(() => vi.advanceTimersByTimeAsync(20));
    expect(direct.result.current).toBe('available');
    const updatedAt = probeState(sibling.key)?.dataUpdatedAt;
    direct.unmount();

    const { result, rerender } = renderHook(
      (transport) => useRemindersRoute(withEarlier ? [earlier, transport] : [transport]),
      { initialProps: withEarlier ? route : sibling, wrapper }
    );

    if (withEarlier) {
      // Verify the earlier origin is present but idle, not filtered out by a pin.
      expect(probeState(earlier.key)).toMatchObject({ status: 'pending', fetchStatus: 'idle' });
    } else {
      rerender(route);
    }
    expect(result.current).toEqual({ route, availability: 'available', checking: false });
    expect(probeState(route.key)).toMatchObject({
      data: 'available',
      dataUpdatedAt: updatedAt,
      fetchStatus: 'idle',
    });
    expect(probeDirect).toHaveBeenCalledOnce();
    expect(probeEarlier).not.toHaveBeenCalled();
    expect(sendMatrix).not.toHaveBeenCalled();
  }
);

it('rechecks a 503 at 30 seconds, then stops polling on success', async () => {
  vi.useFakeTimers();
  const { route, send, wrapper, client } = fixture();
  send
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  const { result } = renderHook(() => useRemindersAvailability(route), { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(29_999));
  expect(client.getQueryCache().getAll()[0]?.state).toMatchObject({
    status: 'error',
    error: { kind: 'unavailable' },
  });
  expect(result.current).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(result.current).toBe('available');
  await act(() => vi.advanceTimersByTimeAsync(90_000));
  expect(send).toHaveBeenCalledTimes(2);
});

it('rechecks an errored probe when the menu reopens after a server outage', async () => {
  vi.useFakeTimers();
  const { route, send, wrapper, client } = fixture();
  send
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 200 }));
  const menu = renderHook(() => useRemindersAvailability(route), { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(client.getQueryCache().getAll()[0]?.state.status).toBe('error');
  menu.unmount();
  await act(() => vi.advanceTimersByTimeAsync(31_000));
  expect(send).toHaveBeenCalledOnce();

  const reopened = renderHook(() => useRemindersAvailability(route), { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(reopened.result.current).toBe('available');
  expect(send).toHaveBeenCalledTimes(2);
});

it('keeps confirmed availability on a background 503 but not a subsequent 404', async () => {
  vi.useFakeTimers();
  const { route, send, wrapper, client } = fixture();
  send
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }));
  const { result } = renderHook(() => useRemindersAvailability(route), { wrapper });
  await act(() => vi.advanceTimersByTimeAsync(10));
  expect(result.current).toBe('available');

  const recheck = () =>
    act(async () => {
      await client.invalidateQueries({ queryKey: ['reminders'] });
      await vi.advanceTimersByTimeAsync(10);
    });
  await recheck();
  expect(client.getQueryCache().getAll()[0]?.state.status).toBe('error');
  expect(result.current).toBe('available');
  await recheck();
  expect(result.current).toBe('unsupported');
});

it('aborts in-flight probes and lists on close, removes cached route queries and leaves shared transport alone', async () => {
  const { mx, route, send, wrapper, client } = fixture();
  const dispose = vi.spyOn(route, 'dispose');
  const unrelated = new QueryClient();
  const signals: AbortSignal[] = [];
  send.mockImplementation(
    (_path, init) =>
      new Promise((_resolve, reject) => {
        if (!init?.signal) throw new Error('Expected an abort signal');
        signals.push(init.signal);
        init.signal.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      })
  );
  client.setQueryData(['not-reminders'], 'keep');
  unrelated.setQueryData(['reminders', 0], 'keep');
  const mounted = renderHook(
    () => ({ probe: useRemindersAvailability(route), list: useRemindersList(route, 'pending') }),
    { wrapper }
  );
  await waitFor(() => expect(signals).toHaveLength(2));
  act(() => markClientClosed(mx));
  expect(signals.every((signal) => signal.aborted)).toBe(true);
  expect(client.getQueriesData({ queryKey: ['reminders'] })).toEqual([]);
  expect(client.getQueryData(['not-reminders'])).toBe('keep');
  expect(unrelated.getQueryData(['reminders', 0])).toBe('keep');
  expect(dispose).not.toHaveBeenCalled();
  mounted.rerender();
  expect(mounted.result.current.probe).toBeUndefined();
  expect(send).toHaveBeenCalledTimes(2);
});

it('removes initial probes and lists that paused offline before dispatch when the client closes', () => {
  onlineManager.setOnline(false);
  const { mx, route, send, wrapper, client } = fixture();
  renderHook(
    () => ({ probe: useRemindersAvailability(route), list: useRemindersList(route, 'pending') }),
    { wrapper }
  );
  const filters = { queryKey: ['reminders'] };
  const fetchStatuses = client
    .getQueryCache()
    .findAll(filters)
    .map(({ state }) => state.fetchStatus);
  expect(fetchStatuses).toEqual(['paused', 'paused']);
  expect(send).not.toHaveBeenCalled();
  act(() => markClientClosed(mx));
  expect(client.getQueryCache().findAll(filters)).toEqual([]);
});

it('keeps all reminder hooks safe without a QueryClientProvider', async () => {
  const { route, send, wrapper } = fixture(false);
  const { result } = renderHook(
    () => ({
      probe: useRemindersAvailability(route),
      list: useRemindersList(route, 'pending'),
      create: useCreateReminder(route),
    }),
    { wrapper }
  );
  expect(result.current.probe).toBeUndefined();
  expect(result.current.list).toMatchObject({
    isLoading: false,
    isPaused: false,
    items: undefined,
    hasNextPage: false,
  });
  expect(result.current.create.available).toBe(false);
  await act(async () => {
    const { room_id, event_id, due_at } = reminder;
    await expect(
      result.current.create.mutation.mutateAsync({ room_id, event_id, due_at })
    ).rejects.toMatchObject({
      kind: 'unavailable',
    });
  });
  expect(send).not.toHaveBeenCalled();
});

it('shares cached availability and list invalidation between direct and hybrid routes to one origin', async () => {
  const { wrapper } = fixture();
  const origin = 'https://api.example.org';
  const direct = matrixRoute(origin, origin);
  const hybrid = matrixRoute(`hybrid:${origin}|room:!room:example.org`, origin);
  direct.send
    .mockResolvedValueOnce(new Response(null, { status: 200 }))
    .mockResolvedValueOnce(Response.json({ items: [], next_cursor: null }))
    .mockResolvedValueOnce(Response.json(reminder));
  hybrid.send.mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: null }));
  const { result, rerender } = renderHook(
    (route) => ({
      probe: useRemindersAvailability(route),
      list: useRemindersList(route, 'pending'),
      create: useCreateReminder(direct.route),
    }),
    { wrapper, initialProps: direct.route }
  );
  await waitFor(() =>
    expect(result.current).toMatchObject({ probe: 'available', list: { items: [] } })
  );
  rerender(hybrid.route);
  expect(result.current).toMatchObject({ probe: 'available', list: { items: [] } });
  expect(hybrid.send).not.toHaveBeenCalled();

  const { room_id, event_id, due_at } = reminder;
  await act(async () => {
    await result.current.create.mutation.mutateAsync({ room_id, event_id, due_at });
  });
  await waitFor(() => expect(result.current.list.items).toEqual([reminder]));
  expect(hybrid.send.mock.calls.map(([path]) => path)).toEqual([
    '/api/reminders?status=pending&limit=100',
  ]);
});

it('cancels an in-flight initial list and fetches a new list when a write settles', async () => {
  const { route, send, wrapper } = fixture();
  send
    .mockImplementationOnce(
      (_path, init) =>
        new Promise((_resolve, reject) => {
          const signal = init?.signal;
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        })
    )
    .mockResolvedValueOnce(Response.json(reminder))
    .mockResolvedValueOnce(Response.json({ items: [reminder], next_cursor: null }));
  const { result } = renderHook(
    () => ({ list: useRemindersList(route, 'pending'), create: useCreateReminder(route) }),
    { wrapper }
  );
  await waitFor(() => expect(send).toHaveBeenCalledOnce());
  const { room_id, event_id, due_at } = reminder;
  act(() => result.current.create.mutation.mutate({ room_id, event_id, due_at }));
  await waitFor(() => expect(result.current.list.items).toEqual([reminder]));
  expect(send.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'GET']);
});

it.each([
  new Response(null, { status: 404 }),
  new MindroomServerError('Lost reply', 0, undefined, { outcomeUnknown: true }),
])('refreshes only the routed account lists on a failed update %#', async (failure) => {
  const { route, send, wrapper, client } = fixture();
  send.mockImplementation(async (_path, init) => {
    if (init?.method === 'PATCH') {
      if (failure instanceof Error) throw failure;
      return failure;
    }
    return Response.json({ items: [reminder], next_cursor: null });
  });
  const { result } = renderHook(
    () => ({ list: useRemindersList(route, 'pending'), update: useUpdateReminder(route) }),
    { wrapper }
  );
  await waitFor(() => expect(result.current.list.items).toEqual([reminder]));
  const scoped = client.getQueryCache().findAll({ queryKey: ['reminders'] })[0]?.queryKey;
  const otherKey = ['reminders', 'another-client', route.key, 'list', 'pending'];
  client.setQueryData(otherKey, []);
  await act(async () => {
    await expect(
      result.current.update.mutation.mutateAsync({ original: reminder, changes: { note: null } })
    ).rejects.toMatchObject({
      kind: failure instanceof Error ? 'outcome_unknown' : 'not_found',
    });
  });
  expect(scoped?.slice(2)).toEqual([route.key, 'list', 'pending']);
  expect(client.getQueryState(otherKey)?.isInvalidated).toBe(false);
  expect(send.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'PATCH', 'GET']);
});
