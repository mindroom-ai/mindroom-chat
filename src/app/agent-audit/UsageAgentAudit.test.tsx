// @vitest-environment jsdom
import { type ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ClientEvent, createClient, RoomEvent, type Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { closeClient } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import type { UseProviderUsageResult } from '../usage/useProviderUsage';
import { UsagePage } from '../usage/UsagePage';
import { action, page, roomId, userId } from './agentAudit.test.shared';

const serverA = 'https://audit.example.test';
const serverB = 'https://second-audit.example.test';
const serverC = 'https://third-audit.example.test';
const mocks = vi.hoisted(() => ({
  send: vi.fn<(path: string, origin: string) => Promise<Response>>(),
  urls: [] as string[],
  usage: {} as UseProviderUsageResult,
  auditAvailable: true,
}));
vi.mock('../usage/useProviderUsage', () => ({ useProviderUsage: () => mocks.usage }));
vi.mock('./useAgentAudit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./useAgentAudit')>()),
  useAgentAuditAvailable: (enabled: boolean) => enabled && mocks.auditAvailable,
}));
vi.mock('../computer/useComputerApiUrl', () => ({
  useComputerApiUrls: () => ({
    urls: mocks.urls,
    pending: false,
    unavailable: false,
  }),
}));
vi.mock('../computer/clientSessions', () => ({
  clientSessions: (_mx: unknown, origin: string) => ({
    send: (path: string) => mocks.send(path, origin),
  }),
}));
vi.mock('../ui/page/Page', () => ({
  Page: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PageHeader: ({ children }: { children: ReactNode }) => <header>{children}</header>,
  PageContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock('../ui/page/PageScroll', () => ({
  PageScroll: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

const runtime = {
  id: 'runtime-1',
  userId: '@runtime:example.test',
  deviceId: 'RUNTIME',
  curveKey: 'example',
};
const makeRoom = (id: string, name: string, membership = 'join', space = false) =>
  ({ roomId: id, name, getMyMembership: () => membership, isSpaceRoom: () => space }) as Room;
const clients: ReturnType<typeof createClient>[] = [];
const renderUsage = (
  rooms = [
    makeRoom(roomId, 'Workshop'),
    makeRoom('!annex:example.test', 'Annex'),
    makeRoom('!invite:example.test', 'Invite', 'invite'),
    makeRoom('!space:example.test', 'Space', 'join', true),
  ]
) => {
  const mx = createClient({ baseUrl: 'https://matrix.example.test', userId });
  clients.push(mx);
  vi.spyOn(mx, 'getRooms').mockReturnValue(rooms);
  const client = new QueryClient();
  const usagePage = () => (
    <MatrixClientProvider value={mx}>
      <QueryClientProvider client={client}>
        <UsagePage />
      </QueryClientProvider>
    </MatrixClientProvider>
  );
  const { rerender } = render(usagePage());
  return { mx, rerender: () => rerender(usagePage()) };
};
const switchTo = (name: string) =>
  fireEvent.click(
    within(screen.getByRole('group', { name: 'Usage views' })).getByRole('button', { name })
  );

beforeEach(() => {
  mocks.send.mockReset().mockImplementation(async () => page([action]));
  mocks.urls = [serverA];
  mocks.auditAvailable = true;
  mocks.usage = {
    status: 'unavailable',
    initialCheckComplete: true,
    available: false,
    hasLowQuota: false,
    loading: false,
    refreshing: false,
    runtimes: [],
    selectedRuntimeId: undefined,
    snapshot: undefined,
    snapshotsByRuntime: {},
    selectRuntime: vi.fn(),
    ensureLoaded: vi.fn(),
    refresh: vi.fn(),
  };
});
afterEach(() => {
  cleanup();
  clients.splice(0).forEach(closeClient);
});

it.each([
  {
    name: 'loading',
    patch: { status: 'loading', loading: true },
    hint: 'Checking provider usage…',
  },
  // Usage shows the unavailable body and retry action when a runtime has no usable snapshot.
  {
    name: 'runtime without a snapshot',
    patch: {
      status: 'ready',
      available: true,
      selectedRuntimeId: runtime.id,
      runtimes: [runtime, { ...runtime, id: 'runtime-2' }],
    },
    hint: 'Usage data unavailable',
  },
] satisfies { name: string; patch: Partial<UseProviderUsageResult>; hint: string }[])(
  'opens Agent Activity while provider usage is $name',
  async ({ patch, hint }) => {
    Object.assign(mocks.usage, patch);
    renderUsage();
    expect(screen.getByText(hint)).toBeTruthy();
    expect(mocks.send).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Usage', pressed: true })).toBeTruthy();
    switchTo('Agent Activity');
    expect(screen.getByRole('button', { name: 'Agent Activity', pressed: true })).toBeTruthy();
    expect(screen.queryByText(hint)).toBeNull();
    expect(screen.queryByRole('button', { name: /^Refresh$/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: 'Runtime' })).toBeNull();
    expect(await screen.findByRole('button', { name: /Read the checklist/ })).toBeTruthy();
    const picker = screen.getByRole('combobox', { name: 'Room' });
    expect(
      within(picker)
        .getAllByRole('option')
        .map((option) => option.textContent)
    ).toEqual(['All rooms', 'Annex', 'Workshop']);
    switchTo('Usage');
    expect(screen.getByText(hint)).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'Agent activity filters' })).toBeNull();
  }
);

it('keeps Usage selected without fetching activity before the provider usage check starts', () => {
  Object.assign(mocks.usage, { status: 'idle', initialCheckComplete: false });
  renderUsage();
  expect(screen.getByRole('button', { name: 'Usage', pressed: true })).toBeTruthy();
  expect(screen.getByText('Checking provider usage…')).toBeTruthy();
  expect(mocks.usage.ensureLoaded).toHaveBeenCalledOnce();
  expect(mocks.send).not.toHaveBeenCalled();
});

it('defaults to Agent Activity once the provider usage check finishes without data', async () => {
  Object.assign(mocks.usage, { status: 'loading', loading: true, initialCheckComplete: false });
  const { rerender } = renderUsage();
  expect(screen.getByRole('button', { name: 'Usage', pressed: true })).toBeTruthy();
  expect(mocks.send).not.toHaveBeenCalled();

  Object.assign(mocks.usage, { status: 'unavailable', loading: false, initialCheckComplete: true });
  rerender();
  expect(screen.getByRole('button', { name: 'Agent Activity', pressed: true })).toBeTruthy();
  expect(screen.queryByText('Usage data unavailable')).toBeNull();
  expect(await screen.findByRole('button', { name: /Read the checklist/ })).toBeTruthy();
});

it('defaults to Agent Activity after an idle provider usage check settles with no joined rooms', async () => {
  Object.assign(mocks.usage, { status: 'idle', initialCheckComplete: false });
  mocks.send.mockImplementation(async () => page([]));
  const { rerender } = renderUsage([]);
  expect(screen.getByRole('button', { name: 'Usage', pressed: true })).toBeTruthy();
  expect(mocks.send).not.toHaveBeenCalled();

  mocks.usage.initialCheckComplete = true;
  rerender();
  expect(screen.getByRole('button', { name: 'Agent Activity', pressed: true })).toBeTruthy();
  expect(screen.queryByText('Usage data unavailable')).toBeNull();
  expect(await screen.findByText('No agent activity matches these filters.')).toBeTruthy();
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith('/api/audit/agent-actions?limit=50', serverA);
});

it('respects an explicit choice of Usage when its check finishes without data', () => {
  Object.assign(mocks.usage, { status: 'loading', loading: true, initialCheckComplete: false });
  const { rerender } = renderUsage();
  switchTo('Usage');

  Object.assign(mocks.usage, { status: 'unavailable', loading: false, initialCheckComplete: true });
  rerender();
  expect(screen.getByRole('button', { name: 'Usage', pressed: true })).toBeTruthy();
  expect(screen.getByText('Usage data unavailable')).toBeTruthy();
  expect(mocks.send).not.toHaveBeenCalled();
});

it('shows the older-server message for endpoint 404 without replacing provider usage', async () => {
  mocks.send.mockResolvedValue(new Response(null, { status: 404 }));
  mocks.auditAvailable = false;
  renderUsage();
  expect(screen.getByRole('button', { name: 'Usage', pressed: true })).toBeTruthy();
  expect(mocks.send).not.toHaveBeenCalled();
  switchTo('Agent Activity');
  expect(
    await screen.findByText('This MindRoom server does not support agent activity yet.')
  ).toBeTruthy();
  expect(mocks.send).toHaveBeenCalledTimes(1);
  switchTo('Usage');
  expect(screen.getByText('Usage data unavailable')).toBeTruthy();
});

it.each(['leaves', 'is deleted'] as const)(
  'clears the selected room from the picker and query when it %s',
  async (change) => {
    const { mx } = renderUsage();
    await screen.findByRole('button', { name: /Read the checklist/ });
    const picker = screen.getByRole('combobox', { name: 'Room' });
    const lastQuery = () =>
      new URL(mocks.send.mock.lastCall?.[0] ?? '', 'https://audit.example.test').searchParams;
    fireEvent.change(picker, { target: { value: roomId } });
    await waitFor(() => expect(lastQuery().get('room_id')).toBe(roomId));
    fireEvent.change(screen.getByRole('combobox', { name: 'Status' }), {
      target: { value: 'completed' },
    });
    await waitFor(() => expect(lastQuery().get('status')).toBe('completed'));
    act(() => {
      const left = makeRoom(roomId, 'Workshop', 'leave');
      vi.mocked(mx.getRooms).mockReturnValue(change === 'leaves' ? [left] : []);
      if (change === 'leaves') mx.emit(RoomEvent.MyMembership, left, 'leave', 'join');
      else mx.emit(ClientEvent.DeleteRoom, roomId);
    });
    expect(picker).toHaveProperty('value', '');
    expect(within(picker).queryByRole('option', { name: 'Workshop' })).toBeNull();
    await waitFor(() => expect(lastQuery().has('room_id')).toBe(false));
    expect(lastQuery().get('status')).toBe('completed');
    expect(mocks.send).toHaveBeenCalledTimes(4);
  }
);

it('blocks invalid date ranges and applies text filters on Enter', async () => {
  renderUsage();
  await screen.findByRole('button', { name: /Read the checklist/ });
  fireEvent.change(screen.getByLabelText('Since'), { target: { value: '2026-12-02T00:00' } });
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
  fireEvent.change(screen.getByLabelText('Until'), { target: { value: '2026-12-01T00:00' } });
  expect(screen.getByRole('alert').textContent).toBe('Since must be at or before Until.');
  expect(mocks.send).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(3));
  const input = screen.getByRole('searchbox', { name: 'Search activity' });
  fireEvent.change(input, { target: { value: ' checklist ' } });
  expect(mocks.send).toHaveBeenCalledTimes(3);
  fireEvent.keyDown(input, { key: 'Enter' });
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(4));
  expect(mocks.send.mock.lastCall?.[0]).toContain('q=checklist');
});

it('does not send applied or pending filters to a new origin after server discovery changes', async () => {
  const requestsTo = (server: string) =>
    mocks.send.mock.calls
      .filter(([, origin]) => origin === server)
      .map(([path]) => Object.fromEntries(new URL(path, server).searchParams));
  vi.useFakeTimers();
  try {
    mocks.urls = [serverA, serverB];
    const { rerender } = renderUsage();
    expect(screen.getByRole('combobox', { name: 'MindRoom server' })).toHaveProperty(
      'value',
      serverA
    );
    fireEvent.change(screen.getByRole('combobox', { name: 'Room' }), { target: { value: roomId } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Agent name' }), {
      target: { value: 'Workshop helper' },
    });
    const search = screen.getByRole('searchbox', { name: 'Search activity' });
    fireEvent.change(search, { target: { value: 'checklist' } });
    fireEvent.keyDown(search, { key: 'Enter' });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(requestsTo(serverA).at(-1)).toEqual({
      limit: '50',
      room_id: roomId,
      agent_name: 'Workshop helper',
      q: 'checklist',
    });

    fireEvent.change(search, { target: { value: 'pending draft' } });
    mocks.urls = [serverB, serverA];
    rerender();
    expect(screen.getByRole('combobox', { name: 'MindRoom server' })).toHaveProperty(
      'value',
      serverA
    );
    expect(screen.getByRole('searchbox', { name: 'Search activity' })).toHaveProperty(
      'value',
      'pending draft'
    );

    mocks.urls = [serverB, serverC];
    rerender();
    expect(screen.getByRole('combobox', { name: 'MindRoom server' })).toHaveProperty(
      'value',
      serverB
    );
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(requestsTo(serverB)).toEqual([{ limit: '50' }]);
    expect(screen.getByRole('searchbox', { name: 'Search activity' })).toHaveProperty('value', '');
  } finally {
    vi.useRealTimers();
  }
});
