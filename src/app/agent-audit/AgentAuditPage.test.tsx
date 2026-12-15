// @vitest-environment jsdom
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ClientEvent, createClient, RoomEvent, type Room } from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { closeClient } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import { AgentAuditPage } from './AgentAuditPage';
import '../ui/__tests__/kitSetup';
import { action, page, roomId, userId } from './agentAudit.test.shared';

const serverA = 'https://audit.example.test';
const serverB = 'https://second-audit.example.test';
const serverC = 'https://third-audit.example.test';
const mocks = vi.hoisted(() => ({
  send: vi.fn<(path: string, origin: string) => Promise<Response>>(),
  urls: [] as string[],
}));
vi.mock('../computer/useComputerApiUrl', () => ({
  useComputerApiUrls: () => ({
    urls: mocks.urls,
    pending: false,
    unavailable: false,
  }),
}));
vi.mock('../computer/clientSessions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../computer/clientSessions')>()),
  clientSessions: (_mx: unknown, origin: string) => ({
    send: (path: string) => mocks.send(path, origin),
  }),
}));

function CurrentPath() {
  return <output aria-label="Current path">{useLocation().pathname}</output>;
}

const makeRoom = (id: string, name: string, membership = 'join', space = false) =>
  ({ roomId: id, name, getMyMembership: () => membership, isSpaceRoom: () => space }) as Room;
const clients: ReturnType<typeof createClient>[] = [];
const renderAudit = (
  rooms = [
    makeRoom(roomId, 'Workshop'),
    makeRoom('!annex:example.test', 'Annex'),
    makeRoom('!invite:example.test', 'Invite', 'invite'),
    makeRoom('!space:example.test', 'Space', 'join', true),
  ],
  screenSize = ScreenSize.Desktop
) => {
  const mx = createClient({ baseUrl: 'https://matrix.example.test', userId });
  clients.push(mx);
  vi.spyOn(mx, 'getRooms').mockReturnValue(rooms);
  const client = new QueryClient();
  const auditPage = () => (
    <MemoryRouter initialEntries={['/audit/']}>
      <ScreenSizeProvider value={screenSize}>
        <MatrixClientProvider value={mx}>
          <QueryClientProvider client={client}>
            <AgentAuditPage />
            <CurrentPath />
          </QueryClientProvider>
        </MatrixClientProvider>
      </ScreenSizeProvider>
    </MemoryRouter>
  );
  const { rerender } = render(auditPage());
  return { mx, rerender: () => rerender(auditPage()) };
};

beforeEach(() => {
  mocks.send.mockReset().mockImplementation(async () => page([action]));
  mocks.urls = [serverA];
});
afterEach(() => {
  clients.splice(0).forEach(closeClient);
  vi.useRealTimers();
});

const filterTrigger = (name: string) => screen.getByRole('button', { name });
const openFilter = (name: string) => {
  fireEvent.click(filterTrigger(name));
  return within(screen.getByRole('menu', { name }));
};
const chooseFilter = (name: string, option: string) => {
  fireEvent.click(openFilter(name).getByRole('menuitemradio', { name: option }));
};

it('shows Agent actions and lists only joined rooms that are not spaces', async () => {
  renderAudit();
  const audit = within(screen.getByTestId('agent-audit-view'));
  expect(audit.getByRole('heading', { level: 1, name: 'Agent actions' })).toBeTruthy();
  expect(audit.queryByRole('button', { name: 'Back' })).toBeNull();
  expect(await audit.findByRole('button', { name: /Read the checklist/ })).toBeTruthy();
  const roomMenu = openFilter('Room');
  expect(roomMenu.getAllByRole('menuitemradio').map((option) => option.textContent)).toEqual([
    'All rooms',
    'Annex',
    'Workshop',
  ]);
});

it('renders an expired approval and requests only expired actions when filtered', async () => {
  const expired = {
    ...action,
    action_id: 'approval:fixture:2',
    status: 'expired',
    summary: 'Review the sketch',
  } as const;
  mocks.send.mockImplementation(async (path) =>
    page(
      new URL(path, serverA).searchParams.get('status') === 'expired'
        ? [expired]
        : [action, expired]
    )
  );
  renderAudit();
  const row = await screen.findByRole('button', { name: /Review the sketch/ });
  expect(within(row).getByText('Expired')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Read the checklist/ })).toBeTruthy();
  chooseFilter('Status', 'Expired');
  await waitFor(() => expect(mocks.send.mock.lastCall?.[0]).toContain('status=expired'));
  expect(await screen.findByRole('button', { name: /Review the sketch/ })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Read the checklist/ })).toBeNull();
});

it('goes back to Activity from the phone header', async () => {
  renderAudit([], ScreenSize.Mobile);
  await screen.findByRole('button', { name: /Read the checklist/ });
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  expect(screen.getByRole('status', { name: 'Current path' }).textContent).toBe('/activity/');
});

it('shows the older-backend fallback when the audit endpoint returns 404', async () => {
  mocks.send.mockResolvedValue(new Response(null, { status: 404 }));
  renderAudit();
  expect(
    await screen.findByText('This MindRoom server does not support agent activity yet.')
  ).toBeTruthy();
  expect(mocks.send).toHaveBeenCalledExactlyOnceWith('/api/audit/agent-actions?limit=50', serverA);
});

it.each(['leaves', 'is deleted'] as const)(
  'clears the selected room from the picker and query when it %s',
  async (change) => {
    const { mx } = renderAudit();
    await screen.findByRole('button', { name: /Read the checklist/ });
    const picker = filterTrigger('Room');
    const lastQuery = () =>
      new URL(mocks.send.mock.lastCall?.[0] ?? '', 'https://audit.example.test').searchParams;
    chooseFilter('Room', 'Workshop');
    await waitFor(() => expect(lastQuery().get('room_id')).toBe(roomId));
    chooseFilter('Status', 'Completed');
    await waitFor(() => expect(lastQuery().get('status')).toBe('completed'));
    act(() => {
      const left = makeRoom(roomId, 'Workshop', 'leave');
      vi.mocked(mx.getRooms).mockReturnValue(change === 'leaves' ? [left] : []);
      if (change === 'leaves') mx.emit(RoomEvent.MyMembership, left, 'leave', 'join');
      else mx.emit(ClientEvent.DeleteRoom, roomId);
    });
    expect(picker.textContent).toBe('All rooms');
    expect(openFilter('Room').queryByRole('menuitemradio', { name: 'Workshop' })).toBeNull();
    await waitFor(() => expect(lastQuery().has('room_id')).toBe(false));
    expect(lastQuery().get('status')).toBe('completed');
    expect(mocks.send).toHaveBeenCalledTimes(4);
  }
);

it('blocks invalid date ranges and applies text filters on Enter', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 11, 2, 12));
  renderAudit();
  await screen.findByRole('button', { name: /Read the checklist/ });
  const since = filterTrigger('Since');
  const until = filterTrigger('Until');
  const openDate = (trigger: HTMLElement) => {
    fireEvent.click(trigger);
    return within(screen.getByRole('dialog', { name: trigger.getAttribute('aria-label')! }));
  };
  const sincePicker = openDate(since);
  fireEvent.click(sincePicker.getByRole('button', { name: 'Next month' }));
  fireEvent.click(sincePicker.getByRole('button', { name: 'Cancel' }));
  expect(mocks.send).toHaveBeenCalledTimes(1);
  const reopened = openDate(since);
  fireEvent.click(reopened.getByRole('button', { name: 'December 2, 2026' }));
  expect(mocks.send).toHaveBeenCalledTimes(1);
  fireEvent.click(reopened.getByRole('button', { name: 'Apply' }));
  const lastQuery = () => new URL(mocks.send.mock.lastCall?.[0] ?? '', serverA).searchParams;
  await waitFor(() => expect(lastQuery().get('since')).toBe(new Date(2026, 11, 2).toISOString()));
  expect(lastQuery().has('until')).toBe(false);

  const untilPicker = openDate(until);
  fireEvent.click(untilPicker.getByRole('button', { name: 'December 1, 2026' }));
  fireEvent.click(untilPicker.getByRole('button', { name: 'Apply' }));
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe('Since must be at or before Until.');
  for (const field of [since, until]) {
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
  }
  expect(mocks.send).toHaveBeenCalledTimes(2);

  const adjusted = openDate(until);
  fireEvent.click(adjusted.getByRole('button', { name: 'December 2, 2026' }));
  fireEvent.click(adjusted.getByRole('button', { name: 'Apply' }));
  await waitFor(() =>
    expect(lastQuery().get('until')).toBe(new Date(2026, 11, 2, 23, 59).toISOString())
  );
  fireEvent.click(openDate(since).getByRole('button', { name: 'Clear' }));
  await waitFor(() => expect(lastQuery().has('since')).toBe(false));
  expect(lastQuery().has('until')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
  await waitFor(() => expect(lastQuery().has('until')).toBe(false));
  const requests = mocks.send.mock.calls.length;
  const input = screen.getByRole('searchbox', { name: 'Search activity' });
  fireEvent.change(input, { target: { value: ' checklist ' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(mocks.send).toHaveBeenCalledTimes(requests);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(lastQuery().get('q')).toBe('checklist'));
  fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
  expect(input).toHaveProperty('value', '');
  expect(document.activeElement).toBe(input);
});

it('does not send applied or pending filters to a new origin after server discovery changes', async () => {
  const requestsTo = (server: string) =>
    mocks.send.mock.calls
      .filter(([, origin]) => origin === server)
      .map(([path]) => Object.fromEntries(new URL(path, server).searchParams));
  vi.useFakeTimers();
  try {
    mocks.urls = [serverA, serverB];
    const { rerender } = renderAudit();
    expect(filterTrigger('MindRoom server').textContent).toBe(serverA);
    chooseFilter('Room', 'Workshop');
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
    expect(filterTrigger('MindRoom server').textContent).toBe(serverA);
    expect(screen.getByRole('searchbox', { name: 'Search activity' })).toHaveProperty(
      'value',
      'pending draft'
    );

    mocks.urls = [serverB, serverC];
    rerender();
    expect(filterTrigger('MindRoom server').textContent).toBe(serverB);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(requestsTo(serverB)).toEqual([{ limit: '50' }]);
    expect(screen.getByRole('searchbox', { name: 'Search activity' })).toHaveProperty('value', '');
  } finally {
    vi.useRealTimers();
  }
});
