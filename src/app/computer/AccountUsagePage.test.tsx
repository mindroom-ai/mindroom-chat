// @vitest-environment jsdom
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createClient, MatrixEvent, Room, type MatrixClient } from 'matrix-js-sdk';
import { MemoryRouter } from 'react-router-dom';
import '../ui/__tests__/kitSetup';
import { ClientConfigProvider } from '../config/useClientConfig';
import {
  matrixPeerKey,
  responseTargetKeys,
  STATUS_READ_TIMEOUTS,
  type MindroomCarrier,
} from '../lib/mindroomHttp';
import { MatrixHttpDiscoveryError, MindroomServerError } from '../lib/mindroomRequestError';
import type { ClientSessions } from './clientSessions';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { isClientClosed, markClientClosed } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { MatrixHttpCarrier } from '../matrix/matrixHttpTransport';
import fixture from '../usage/__fixtures__/codexAccountUsage.json';
import { AccountUsagePage } from './AccountUsagePage';
import {
  PersonalCodexAvailability,
  usePersonalCodexAvailability,
} from './PersonalCodexAvailability';
import { directMindroomTransport, MindroomTransport } from './mindroomTransport';
import { flushMindroomBeforeRevoke } from './mindroomTransportLifecycle';
import { usePersonalCodexTransports } from './useAccountMindroomTransports';

vi.mock('./useAccountMindroomTransports', () => ({ usePersonalCodexTransports: vi.fn() }));
vi.mock('../matrix/openidAudience', () => ({ readOpenIdBinding: async () => false }));
const { refreshOrg } = vi.hoisted(() => ({ refreshOrg: vi.fn() }));
vi.mock('../usage/useProviderUsage', () => ({
  useProviderUsage: () => ({
    available: false,
    runtimes: [],
    ensureLoaded: () => undefined,
    refresh: refreshOrg,
  }),
}));
vi.mock('../i18n/useAppLanguageCode', () => ({ useAppLanguageCode: () => 'en' }));
vi.mock('react-i18next', async () => {
  const { translateFromEn } = await import('../../test/utils/i18n');
  return { useTranslation: () => ({ t: translateFromEn, i18n: { language: 'en' } }) };
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  refreshOrg.mockClear();
  onlineManager.setOnline(true);
  vi.useRealTimers();
});

const path = '/api/client/codex-usage';
function route(
  host: string,
  {
    available = true,
    report = () => fixture,
    probeStatus = () => 200,
    room = `!room:${host}`,
    direct,
  }: {
    available?: boolean | (() => boolean | Promise<boolean>);
    report?: () => unknown;
    probeStatus?: () => number;
    room?: string;
    direct?: ClientSessions;
  } = {}
) {
  const target = matrixPeerKey(room, `@mindroom_agent:${host}`);
  const send = vi.fn<MindroomCarrier['send']>(async (url) => {
    const response =
      url === `${path}/available`
        ? Response.json(
            { available: typeof available === 'function' ? await available() : available },
            { status: probeStatus() }
          )
        : Response.json(await report());
    responseTargetKeys.set(response, target);
    return response;
  });
  return {
    server: new MindroomTransport(
      matrixPeerKey(room),
      direct ? 'https://shared.test' : undefined,
      direct,
      { send }
    ),
    send,
    target,
  };
}

function AvailabilityEcho() {
  const { servers, pending } = usePersonalCodexAvailability();
  return (
    <span data-pending={pending || undefined}>
      {servers.length ? 'Personal usage offered' : 'No personal usage'}
    </span>
  );
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((finish) => {
    resolve = finish;
  });
  return { promise, resolve };
}

function app(
  matrixRoutes?: MindroomTransport[],
  directRoutes: MindroomTransport[] = [],
  client = {} as MatrixClient
) {
  if (matrixRoutes)
    vi.mocked(usePersonalCodexTransports).mockReturnValue({
      matrixGroups: matrixRoutes.map((route) => [route.key, [route]]),
      directRoutes,
      discoveryPending: false,
    });
  const query = new QueryClient();
  const tree = (open: boolean, mx = client) => (
    <QueryClientProvider client={query}>
      <MatrixClientProvider value={mx}>
        <ClientConfigProvider value={{}}>
          <ScreenSizeProvider value={ScreenSize.Mobile}>
            <PersonalCodexAvailability>
              <AvailabilityEcho />
              <AvailabilityEcho />
              <MemoryRouter initialEntries={['/usage/']}>
                {open && <AccountUsagePage />}
              </MemoryRouter>
            </PersonalCodexAvailability>
          </ScreenSizeProvider>
        </ClientConfigProvider>
      </MatrixClientProvider>
    </QueryClientProvider>
  );
  const view = render(tree(false));
  return {
    client,
    open: (mx?: MatrixClient) => view.rerender(tree(true, mx)),
    leave: () => view.rerender(tree(false)),
  };
}

it('tries sibling rooms sequentially on discovery failure and again on Retry', async () => {
  const actual = await vi.importActual<typeof import('./useAccountMindroomTransports')>(
    './useAccountMindroomTransports'
  );
  vi.mocked(usePersonalCodexTransports).mockImplementation(actual.usePersonalCodexTransports);
  const viewer = '@alice:rooms.test';
  const peer = '@mindroom_agent:rooms.test';
  const mx = createClient({ baseUrl: 'https://rooms.test', userId: viewer });
  const first = '!a:rooms.test';
  const sibling = '!b:rooms.test';
  for (const id of [first, sibling, '!c:rooms.test']) {
    const room = new Room(id, mx, viewer);
    room.currentState.setStateEvents(
      [viewer, peer].map(
        (userId) =>
          new MatrixEvent({
            type: 'm.room.member',
            state_key: userId,
            sender: userId,
            room_id: room.roomId,
            content: { membership: 'join' },
          })
      )
    );
    room.updateMyMembership('join');
    mx.store.storeRoom(room);
  }
  let reachable = false;
  const attempted: string[] = [];
  const target = matrixPeerKey(sibling, peer);
  const send = vi.spyOn(MatrixHttpCarrier.prototype, 'send');
  send.mockImplementation(async function (this: MatrixHttpCarrier, url) {
    const roomId = (Reflect.get(this, 'target') as { roomId: string }).roomId;
    attempted.push(roomId);
    if (roomId === first || !reachable) throw new MatrixHttpDiscoveryError();
    const response = Response.json(url === path ? fixture : { available: true });
    responseTargetKeys.set(response, target);
    return response;
  });
  const view = app(undefined, [], mx);
  try {
    view.open();
    await screen.findByTestId('usage-unavailable', {}, { timeout: 3_000 });
    reachable = true;
    const before = attempted.length;
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByRole('article', { name: 'fictional-work' });
    expect(attempted.slice(before)).toEqual([first, sibling, sibling]);
    expect(send).toHaveBeenLastCalledWith(
      path,
      expect.objectContaining({ targetKey: target }),
      expect.any(Function)
    );
  } finally {
    act(() => markClientClosed(mx));
  }
});

it('hides and aborts private usage at deactivation, before the final request finishes', async () => {
  const late = deferred<typeof fixture>();
  let refresh = false;
  const personal = route('private.test', { report: () => (refresh ? late.promise : fixture) });
  const background = route('checking.test', { available: () => new Promise(() => undefined) });
  const view = app([personal.server, background.server]);
  view.open();
  await screen.findByRole('article', { name: 'fictional-work' });
  refresh = true;
  fireEvent.click(screen.getByRole('button', { name: 'Refresh my Codex accounts' }));
  await waitFor(() => expect(personal.send).toHaveBeenCalledTimes(4));
  const [, report, canDispatchReport] = personal.send.mock.calls.at(-1)!;
  const [, capability, canDispatchCapability] = background.send.mock.calls[0]!;
  expect(canDispatchReport?.()).toBe(true);
  expect(canDispatchCapability?.()).toBe(true);
  const drain = deferred<void>();
  const finalRequest = vi.fn(() => drain.promise);
  directMindroomTransport(view.client, 'https://private.test')!.beforeRevoke(finalRequest);
  let flushed: Promise<void> | undefined;
  try {
    act(() => {
      flushed = flushMindroomBeforeRevoke(view.client);
      expect(report?.signal?.aborted).toBe(true);
      expect(capability?.signal?.aborted).toBe(true);
      expect(canDispatchReport?.()).toBe(false);
      expect(canDispatchCapability?.()).toBe(false);
    });
    expect(finalRequest).toHaveBeenCalledOnce();
    expect(isClientClosed(view.client)).toBe(false);
    expect(screen.queryByRole('heading', { name: 'My Codex accounts' })).toBeNull();
    expect(screen.getAllByText('No personal usage')).toHaveLength(2);
    await act(async () => late.resolve(fixture));
    expect(screen.queryByRole('article', { name: 'fictional-work' })).toBeNull();
  } finally {
    drain.resolve();
    await flushed;
    act(() => markClientClosed(view.client));
  }
});

it('shows the missing server by its pinned identity without reading the remaining server', async () => {
  const first = route('one.test');
  const other = route('other.test');
  const view = app([first.server, other.server]);
  view.open();
  await screen.findByRole('article', { name: 'fictional-work' });
  vi.mocked(usePersonalCodexTransports).mockReturnValue({
    matrixGroups: [[other.server.key, [other.server]]],
    directRoutes: [],
    discoveryPending: false,
  });
  view.open();
  await screen.findByText('The personal report is unavailable on this server.');
  expect(screen.queryByRole('article', { name: 'fictional-work' })).toBeNull();
  const label = '@mindroom_agent:one.test (Matrix)';
  const picker = screen.getByRole('button', { name: 'Server' });
  expect(within(picker).getByText(label)).toBeTruthy();
  expect(other.send).toHaveBeenCalledOnce();
  vi.mocked(usePersonalCodexTransports).mockReturnValue({
    matrixGroups: [],
    directRoutes: [],
    discoveryPending: false,
  });
  view.open();
  expect(screen.getByText(label)).toBeTruthy();
});

it('shares an encrypted capability probe and shows a non-admin breakdown only after opening Usage', async () => {
  const { server, send, target } = route('one.test');
  const view = app([server]);
  await waitFor(() => expect(screen.getAllByText('Personal usage offered')).toHaveLength(2));
  expect(send.mock.calls).toEqual([
    [`${path}/available`, expect.objectContaining({ method: 'GET' }), expect.any(Function)],
  ]);
  view.open();
  const card = await screen.findByRole('article', { name: 'fictional-work' });
  expect(send.mock.calls.at(-1)).toEqual([
    path,
    expect.objectContaining({ method: 'GET', targetKey: target, ...STATUS_READ_TIMEOUTS }),
    expect.any(Function),
  ]);
  expect(screen.queryByTestId('usage-unavailable')).toBeNull();
  expect(within(card).getAllByText('API estimate: $2.05').length).toBeGreaterThan(0);
  const summary = within(card).getByText('Activity and quota details');
  fireEvent.click(summary);
  expect(summary.closest('details')?.open).toBe(true);
  expect(within(card).getByText('Daily activity (UTC)')).toBeTruthy();
  expect(within(card).getByText('fictional-codex')).toBeTruthy();
  expect(within(card).getByText('Research')).toBeTruthy();
  expect(within(card).getByText('Quota readings (UTC)')).toBeTruthy();
});

it('retries organization discovery without forcing provider checks from personal Refresh', async () => {
  const backend = route('personal.test');
  const view = app([backend.server]);
  view.open();
  await screen.findByRole('article', { name: 'fictional-work' });
  expect(screen.queryByTestId('usage-unavailable')).toBeNull();
  expect(refreshOrg).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh my Codex accounts' }));
  expect(refreshOrg).toHaveBeenCalledExactlyOnceWith(false);
  await waitFor(() => expect(backend.send).toHaveBeenCalledTimes(4));
});

it('does not read a report from an unsupported server', async () => {
  const negative = route('old.test', { available: false });
  const view = app([negative.server]);
  view.open();
  await screen.findByTestId('usage-unavailable');
  expect(negative.send).toHaveBeenCalledOnce();
  expect(screen.getAllByText('No personal usage')).toHaveLength(2);
});

it('pins the chosen server and drops late results after changing route and client', async () => {
  let finish: (body: typeof fixture) => void = () => undefined;
  const late = new Promise<typeof fixture>((resolve) => {
    finish = resolve;
  });
  const first = route('one.test', { report: () => late });
  const second = route('two.test', {
    report: () => ({ ...fixture, accounts: [{ ...fixture.accounts[0]!, connection: 'second' }] }),
  });
  const view = app([first.server, second.server]);
  await waitFor(() => expect(screen.getAllByText('Personal usage offered')).toHaveLength(2));
  view.open();
  const picker = await screen.findByRole('button', { name: 'Server' });
  await waitFor(() => expect(first.send).toHaveBeenCalledTimes(2));
  expect(second.send).toHaveBeenCalledOnce();
  fireEvent.click(picker);
  fireEvent.click(await screen.findByText('@mindroom_agent:two.test (Matrix)'));
  await screen.findByRole('article', { name: 'second' });
  await act(async () => finish(fixture));
  expect(screen.queryByRole('article', { name: 'fictional-work' })).toBeNull();
  const newIdentity = route('two.test', { available: false });
  vi.mocked(usePersonalCodexTransports).mockReturnValue({
    matrixGroups: [[newIdentity.server.key, [newIdentity.server]]],
    directRoutes: [],
    discoveryPending: false,
  });
  act(() => markClientClosed(view.client));
  expect(screen.queryByRole('article', { name: 'second' })).toBeNull();
  view.open({} as MatrixClient);
  await screen.findByTestId('usage-unavailable');
  expect(newIdentity.send).toHaveBeenCalledOnce();
});

it('remembers only the selected identity on page reentry and resets it for a new client', async () => {
  let finish: (body: typeof fixture) => void = () => undefined;
  const late = new Promise<typeof fixture>((resolve) => {
    finish = resolve;
  });
  const first = route('one.test');
  const report = vi
    .fn<() => unknown>(() => ({
      ...fixture,
      accounts: [{ ...fixture.accounts[0]!, connection: 'selected' }],
    }))
    .mockReturnValueOnce(late);
  const second = route('two.test', { report });
  const view = app([first.server, second.server]);
  view.open();
  await screen.findByRole('article', { name: 'fictional-work' });
  fireEvent.click(await screen.findByRole('button', { name: 'Server' }));
  fireEvent.click(await screen.findByText('@mindroom_agent:two.test (Matrix)'));
  await waitFor(() => expect(report).toHaveBeenCalledOnce());

  view.leave();
  expect(screen.queryByTestId('usage-view')).toBeNull();
  view.open();
  await screen.findByRole('article', { name: 'selected' });
  expect(second.send).toHaveBeenLastCalledWith(
    path,
    expect.objectContaining({ method: 'GET', targetKey: second.target }),
    expect.any(Function)
  );
  expect(first.send).toHaveBeenCalledTimes(2);
  await act(async () => finish(fixture));
  expect(screen.queryByRole('article', { name: 'fictional-work' })).toBeNull();
  expect(screen.getByRole('article', { name: 'selected' })).toBeTruthy();

  view.open({} as MatrixClient);
  await screen.findByRole('article', { name: 'fictional-work' });
  expect(report).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('article', { name: 'selected' })).toBeNull();
});

it('keeps the same Matrix agent selected when its representative room changes', async () => {
  let finish: (body: typeof fixture) => void = () => undefined;
  const late = new Promise<typeof fixture>((resolve) => {
    finish = resolve;
  });
  const old = route('agent.test', { report: () => late });
  const replacement = route('agent.test', {
    room: '!replacement:agent.test',
    report: () => ({ ...fixture, accounts: [{ ...fixture.accounts[0]!, connection: 'current' }] }),
  });
  const other = route('other.test');
  const view = app([old.server, other.server]);
  await waitFor(() => expect(screen.getAllByText('Personal usage offered')).toHaveLength(2));
  view.open();
  await waitFor(() =>
    expect(old.send).toHaveBeenLastCalledWith(
      path,
      expect.objectContaining({ method: 'GET', targetKey: old.target }),
      expect.any(Function)
    )
  );

  vi.mocked(usePersonalCodexTransports).mockReturnValue({
    matrixGroups: [
      [other.server.key, [other.server]],
      [replacement.server.key, [replacement.server]],
    ],
    directRoutes: [],
    discoveryPending: false,
  });
  view.open();
  await screen.findByRole('article', { name: 'current' });
  expect(replacement.send).toHaveBeenLastCalledWith(
    path,
    expect.objectContaining({ method: 'GET', targetKey: replacement.target }),
    expect.any(Function)
  );
  expect(other.send).toHaveBeenCalledOnce();
  await act(async () => finish(fixture));
  expect(screen.queryByRole('article', { name: 'fictional-work' })).toBeNull();
  expect(screen.getByRole('article', { name: 'current' })).toBeTruthy();
});

it('covers a multi-minute pending scan, then bounds further retries and offers manual refresh', async () => {
  let pending = true;
  const backend = route('pending.test', {
    report: () =>
      pending
        ? {
            ...fixture,
            as_of: null,
            pending: true,
            accounts: [
              {
                ...fixture.accounts[0],
                reported_tokens_7d: null,
                api_equivalent_usd_7d: null,
                incomplete: true,
                by_day: [],
                by_model: [],
                by_agent: [],
                history: [],
              },
            ],
          }
        : fixture,
  });
  const view = app([backend.server]);
  await waitFor(() => expect(screen.getAllByText('Personal usage offered')).toHaveLength(2));
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-15T12:01:00Z'));
  await act(async () => view.open());
  expect(screen.getByText(/checking your Codex accounts/i)).toBeTruthy();
  expect(screen.queryByText(/you can refresh again/i)).toBeNull();
  expect(screen.getByText('76% left')).toBeTruthy();
  expect(screen.queryByText(/recent pace/)).toBeNull();

  await act(async () => vi.advanceTimersByTimeAsync(125_000));
  const refresh = screen.getByRole<HTMLButtonElement>('button', {
    name: 'Refresh my Codex accounts',
  });
  expect(refresh.disabled).toBe(true);
  pending = false;
  await act(async () => vi.advanceTimersByTimeAsync(30_000));
  expect(screen.getByText(/about 48% could be used by reset/)).toBeTruthy();

  pending = true;
  await act(async () => fireEvent.click(refresh));
  const reportReads = () => backend.send.mock.calls.filter(([url]) => url === path).length;
  const from = reportReads();
  await act(async () => vi.advanceTimersByTimeAsync(360_000));
  expect(reportReads() - from).toBe(14);
  expect(refresh.disabled).toBe(false);
  expect(screen.getByText(/you can refresh again/i)).toBeTruthy();
  pending = false;
  await act(async () => fireEvent.click(refresh));
  expect(screen.getByText(/about 48% could be used by reset/)).toBeTruthy();
  const reads = reportReads();

  vi.setSystemTime(new Date('2026-12-15T15:01:00Z'));
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(screen.queryByText('76% left')).toBeNull();
  expect(screen.getByText(/quota window has expired/)).toBeTruthy();
  expect(reportReads()).toBe(reads);
});

it.each(['reconnect', 'manual retry'] as const)(
  'recovers the open page after transient discovery failure on %s',
  async (action) => {
    let status = 503;
    const backend = route('starting.test', { probeStatus: () => status });
    const view = app([backend.server]);
    view.open();
    await screen.findByTestId('usage-unavailable', {}, { timeout: 3_000 });
    expect(backend.send.mock.calls.every(([url]) => url === `${path}/available`)).toBe(true);
    status = 200;
    if (action === 'reconnect') {
      act(() => onlineManager.setOnline(false));
      act(() => onlineManager.setOnline(true));
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    }
    await screen.findByRole('article', { name: 'fictional-work' });
  }
);

it('tries distinct Matrix peers sharing an offline origin without retrying HTTPS per peer', async () => {
  const send = vi.fn().mockRejectedValue(new MindroomServerError('Offline', 0));
  const direct = {
    send,
    probe: () => Promise.resolve(new Response(null, { status: 503 })),
  } as unknown as ClientSessions;
  const unsupported = route('one.test', { direct, available: false });
  const supported = route('two.test', { direct });
  const view = app([unsupported.server, supported.server], [unsupported.server]);
  await waitFor(() => expect(screen.getAllByText('Personal usage offered')).toHaveLength(2));
  expect(send).toHaveBeenCalledTimes(1);
  expect(unsupported.send).toHaveBeenCalledOnce();
  expect(supported.send).toHaveBeenCalledOnce();
  view.open();
  await screen.findByRole('article', { name: 'fictional-work' });
  expect(supported.send).toHaveBeenCalledTimes(2);
  expect(send).toHaveBeenCalledTimes(1);
});

it('keeps the open Matrix report pinned and refreshable after HTTPS recovers', async () => {
  vi.useFakeTimers();
  let reachable = false;
  const send = vi.fn(async () => {
    if (!reachable) throw new MindroomServerError('Offline', 0);
    return Response.json({ available: true });
  });
  const direct = { send } as unknown as ClientSessions;
  const linked = route('published.test', { direct });
  const view = app([linked.server], [linked.server]);
  await act(async () => vi.advanceTimersByTimeAsync(10));
  await act(async () => view.open());
  expect(screen.getByRole('article', { name: 'fictional-work' })).toBeTruthy();
  expect(send).toHaveBeenCalledOnce();
  expect(linked.send).toHaveBeenCalledTimes(2);

  reachable = true;
  await act(async () => vi.advanceTimersByTimeAsync(300_100));
  expect(send).toHaveBeenCalledTimes(2);
  expect(linked.send.mock.calls.map(([url]) => url)).toEqual([
    `${path}/available`,
    path,
    `${path}/available`,
  ]);
  expect(screen.getByRole('article', { name: 'fictional-work' })).toBeTruthy();

  await act(async () =>
    fireEvent.click(screen.getByRole('button', { name: 'Refresh my Codex accounts' }))
  );
  expect(linked.send).toHaveBeenCalledTimes(5);
  expect(linked.send).toHaveBeenLastCalledWith(
    path,
    expect.objectContaining({ method: 'GET', targetKey: linked.target }),
    expect.any(Function)
  );
  expect(send).toHaveBeenCalledTimes(3);
});

it('rechecks capabilities on Refresh without switching away from the pinned HTTPS report', async () => {
  vi.useFakeTimers();
  let reachable = true;
  const send = vi.fn(async (url: string) => {
    if (!reachable) throw new MindroomServerError('Offline', 0);
    return Response.json(url === `${path}/available` ? { available: true } : fixture);
  });
  const linked = route('published.test', {
    direct: { send } as unknown as ClientSessions,
    available: () => !reachable,
  });
  const view = app([linked.server], [linked.server]);
  await act(async () => vi.advanceTimersByTimeAsync(10));
  await act(async () => view.open());
  expect(screen.getByRole('article', { name: 'fictional-work' })).toBeTruthy();

  reachable = false;
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Refresh my Codex accounts' }));
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    `${path}/available`,
    path,
    `${path}/available`,
    path,
  ]);
  expect(linked.send.mock.calls).toEqual([
    [`${path}/available`, expect.objectContaining({ method: 'GET' }), expect.any(Function)],
    [`${path}/available`, expect.objectContaining({ method: 'GET' }), expect.any(Function)],
  ]);
  expect(screen.getByRole('article', { name: 'fictional-work' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Server' })).toBeTruthy();
});

it('updates support after five focused minutes without reading the report off-page', async () => {
  vi.useFakeTimers();
  let finish: (available: boolean) => void = () => undefined;
  const next = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  let available: boolean | Promise<boolean> = false;
  const backend = route('hot-reload.test', { available: () => available });
  app([backend.server]);
  await act(async () => vi.advanceTimersByTimeAsync(10));
  expect(screen.getAllByText('No personal usage')).toHaveLength(2);
  expect(backend.send).toHaveBeenCalledOnce();
  available = next;
  await act(async () => vi.advanceTimersByTimeAsync(299_000));
  expect(backend.send).toHaveBeenCalledOnce();
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  for (const consumer of screen.getAllByText('No personal usage'))
    expect(consumer.hasAttribute('data-pending')).toBe(false);
  await act(async () => {
    finish(true);
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(screen.getAllByText('Personal usage offered')).toHaveLength(2);
  expect(backend.send).toHaveBeenCalledTimes(2);

  available = false;
  await act(async () => vi.advanceTimersByTimeAsync(299_000));
  expect(backend.send).toHaveBeenCalledTimes(2);
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(screen.getAllByText('No personal usage')).toHaveLength(2);
  expect(backend.send).toHaveBeenCalledTimes(3);
  expect(backend.send.mock.calls.every(([url]) => url === `${path}/available`)).toBe(true);
});

it.each([true, false, null])(
  'checks distinct Matrix installations sharing an origin when HTTPS support is %s',
  async (available) => {
    const send = vi.fn(() =>
      Promise.resolve(Response.json({ available }, { status: available === null ? 404 : 200 }))
    );
    const direct = { send } as unknown as ClientSessions;
    const linked = route('published.test', { direct });
    const independent = route('other-installation.test', { direct });
    app([linked.server, independent.server], [linked.server]);
    await waitFor(() => expect(independent.send).toHaveBeenCalledOnce());
    await waitFor(() => expect(linked.send).toHaveBeenCalledOnce());
    expect(screen.getAllByText('Personal usage offered')).toHaveLength(2);
    expect(send).toHaveBeenCalledOnce();
  }
);
