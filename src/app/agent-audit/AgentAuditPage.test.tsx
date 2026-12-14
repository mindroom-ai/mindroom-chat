// @vitest-environment jsdom
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  Room,
  RoomEvent,
  RoomState,
  RoomStateEvent,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cacheDb from '../event-store/cache/db';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { closeClient } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import * as sessionStore from '../matrix/session/useSessionStore';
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
  ({
    roomId: id,
    name,
    getMyMembership: () => membership,
    isSpaceRoom: () => space,
    findEventById: () => undefined,
    currentState: new RoomState(id),
  }) as Room;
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
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) => mx.getRooms().find((room) => room.roomId === id) ?? null
  );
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
  vi.restoreAllMocks();
});

const filterTrigger = (name: string) => screen.getByRole('button', { name, expanded: false });
const filtersButton = () => screen.getByRole('button', { name: /^Filters(?: \(.*\))?$/ });
const showFilters = () => fireEvent.click(filtersButton());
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
  expect(audit.queryByRole('button', { name: 'Room', expanded: false })).toBeNull();
  showFilters();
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
    category: 'approval',
    source_kind: 'approval',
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
  showFilters();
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
    showFilters();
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
  renderAudit();
  await screen.findByRole('button', { name: /Read the checklist/ });
  showFilters();
  const since = screen.getByLabelText('Since');
  const until = screen.getByLabelText('Until');
  fireEvent.change(since, { target: { value: '2026-12-02T00:00' } });
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(2));
  fireEvent.change(until, { target: { value: '2026-12-01T00:00' } });
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe('Since must be at or before Until.');
  for (const field of [since, until]) {
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('data-invalid')).toBe('');
    expect(field.getAttribute('aria-describedby')).toBe(alert.id);
  }
  expect(mocks.send).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(3));
  const input = screen.getByRole('searchbox', { name: 'Search activity' });
  fireEvent.change(input, { target: { value: ' checklist ' } });
  fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
  expect(mocks.send).toHaveBeenCalledTimes(3);
  fireEvent.keyDown(input, { key: 'Enter' });
  await vi.waitFor(() => expect(mocks.send).toHaveBeenCalledTimes(4));
  expect(mocks.send.mock.lastCall?.[0]).toContain('q=checklist');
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
    showFilters();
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
    showFilters();
    expect(filterTrigger('MindRoom server').textContent).toBe(serverB);
    await act(() => vi.advanceTimersByTimeAsync(300));
    expect(requestsTo(serverB)).toEqual([{ limit: '50' }]);
    expect(screen.getByRole('searchbox', { name: 'Search activity' })).toHaveProperty('value', '');
  } finally {
    vi.useRealTimers();
  }
});

it('uses only the display name bound to the selected server and otherwise shows the agent identifier', async () => {
  mocks.urls = [serverA, serverB, serverC];
  mocks.send.mockImplementation(async (_path, origin) =>
    page([{ ...action, agent_name: origin === serverB ? 'maker_west' : 'maker' }])
  );
  const { mx } = renderAudit([]);
  const room = new Room(roomId, mx, userId);
  room.updateMyMembership('join');
  mx.reEmitter.reEmit(room, [RoomStateEvent.Events, RoomStateEvent.Members]);
  const member = (id: string, name: string, membership = 'join') =>
    new MatrixEvent({
      event_id: `$${id}-${membership}`,
      type: 'm.room.member',
      room_id: roomId,
      sender: id,
      state_key: id,
      content: { membership, displayname: name },
    });
  const publish = (id: string, origin: string) =>
    new MatrixEvent({
      type: 'io.mindroom.server',
      room_id: roomId,
      sender: id,
      state_key: id,
      content: { api_origin: origin },
    });
  const mira = '@mindroom_maker:example.test';
  const scout = '@mindroom_maker_west:example.test';
  const piper = '@mindroom_maker_east:example.test';
  room.currentState.setStateEvents([
    member(userId, 'Reader'),
    member(mira, 'Mira'),
    publish(mira, serverA),
    member(scout, 'Scout'),
    publish(scout, serverB),
    member(piper, 'Piper'),
  ]);
  vi.mocked(mx.getRooms).mockReturnValue([room]);
  act(() => {
    mx.emit(ClientEvent.Room, room);
  });
  expect(await screen.findByRole('button', { name: /^Mira.*Read the checklist/ })).toBeTruthy();
  act(() => room.currentState.setStateEvents([publish(piper, serverA)]));
  expect(screen.getByRole('button', { name: /^Mira.*Read the checklist/ })).toBeTruthy();
  showFilters();
  chooseFilter('MindRoom server', serverB);
  expect(await screen.findByRole('button', { name: /^Scout.*Read the checklist/ })).toBeTruthy();
  // Even an exact name from a different origin cannot label this record.
  showFilters();
  chooseFilter('MindRoom server', serverC);
  expect(await screen.findByRole('button', { name: /^maker.*Read the checklist/ })).toBeTruthy();
  showFilters();
  chooseFilter('MindRoom server', serverA);
  expect(await screen.findByRole('button', { name: /^Mira.*Read the checklist/ })).toBeTruthy();
  act(() => room.currentState.setStateEvents([member(mira, 'Mira', 'leave')]));
  expect(screen.getByRole('button', { name: /^maker.*Read the checklist/ })).toBeTruthy();
});

it('keeps the selected server visible while filters are closed, including on an empty feed', async () => {
  mocks.urls = [serverA, serverB];
  mocks.send.mockImplementation(async (_path, origin) => page(origin === serverA ? [action] : []));
  renderAudit();
  await screen.findByRole('button', { name: /Read the checklist/ });
  expect(screen.getByText(serverA, { exact: true })).toBeTruthy();
  showFilters();
  chooseFilter('MindRoom server', serverB);
  await screen.findByText('No agent activity matches these filters.');
  expect(filtersButton().getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText(serverB, { exact: true })).toBeTruthy();
  expect(screen.queryByText(serverA, { exact: true })).toBeNull();
});

it('shows consecutive commands with the same reply target individually across pages', async () => {
  const command = {
    ...action,
    event_id: '$workshop',
    summary: 'Tool call completed',
    tool_name: 'run_shell_command',
  };
  const second = { ...command, action_id: 'tool:fixture:2', timestamp: '2026-12-01T12:00:19Z' };
  mocks.send.mockImplementation(async (path) =>
    new URL(path, serverA).searchParams.has('cursor') ? page([second]) : page([command], 'next')
  );
  renderAudit();
  await screen.findByRole('button', { name: /ran a command/i });
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await waitFor(() =>
    expect(screen.getAllByRole('button', { name: /ran a command/i })).toHaveLength(2)
  );
  const rows = screen.getAllByRole('button', { name: /ran a command/i });
  for (const row of rows) {
    expect(row.getAttribute('aria-haspopup')).toBe('dialog');
    expect(within(row).getByText('Completed').classList.contains('visually-hidden')).toBe(true);
  }
  const times = (buttons: HTMLElement[]) =>
    buttons.map((row) => row.querySelector('time')?.dateTime);
  fireEvent.click(screen.getByRole('switch', { name: 'Show raw records' }));
  const rawRows = screen.getAllByRole('button', { name: /Tool call completed.*run_shell_command/ });
  expect(times(rawRows)).toEqual(times(rows));
  for (const row of rawRows)
    expect(within(row).getByText('Completed').classList.contains('visually-hidden')).toBe(false);
});

it.each(['$thread-root', '$audit-event'])(
  'removes the local root preview and jump when %s is redacted with the audit open',
  async (targetId) => {
    const threadId = '$thread-root';
    const eventId = '$audit-event';
    const title = 'Local root without a saved summary';
    mocks.send.mockImplementation(async () =>
      page([{ ...action, thread_id: threadId, event_id: eventId }])
    );
    const { mx } = renderAudit([]);
    const room = new Room(roomId, mx, userId);
    room.updateMyMembership('join');
    mx.reEmitter.reEmit(room, [RoomEvent.Redaction]);
    await room.addLiveEvents(
      [
        new MatrixEvent({
          event_id: threadId,
          type: 'm.room.message',
          room_id: roomId,
          sender: userId,
          origin_server_ts: 100,
          content: { msgtype: 'm.text', body: title },
        }),
        new MatrixEvent({
          event_id: eventId,
          type: 'm.room.message',
          room_id: roomId,
          sender: userId,
          origin_server_ts: 101,
          content: { msgtype: 'm.text', body: 'Follow-up prompt' },
        }),
      ],
      { addToState: false }
    );
    vi.mocked(mx.getRooms).mockReturnValue([room]);
    act(() => {
      mx.emit(ClientEvent.Room, room);
    });
    await screen.findByText(title);
    expect(screen.getByRole('button', { name: 'Thread', exact: true })).toBeTruthy();
    await act(() =>
      room.addLiveEvents(
        [
          new MatrixEvent({
            event_id: '$redaction',
            type: 'm.room.redaction',
            room_id: roomId,
            sender: userId,
            origin_server_ts: 102,
            redacts: targetId,
            content: { redacts: targetId },
          }),
        ],
        { addToState: false }
      )
    );
    expect(room.findEventById(targetId)?.isRedacted()).toBe(true);
    expect(screen.queryByText(title)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thread', exact: true })).toBeNull();
    expect(screen.getByRole('button', { name: /Read the checklist/ })).toBeTruthy();
    expect(mocks.send).toHaveBeenCalledOnce();
  }
);

it('uses the cached thread title on later pages without reloading room summaries', async () => {
  const sessionId = 'audit-pagination';
  const threadId = '$checklist';
  vi.spyOn(sessionStore, 'useActiveSession').mockReturnValue({
    sessionId,
    baseUrl: 'https://matrix.example.test',
    userId,
    deviceId: 'TEST',
    accessToken: '',
    lastUsedAt: 0,
  });
  const load = vi
    .spyOn(cacheDb, 'loadCachedThreadSummaries')
    .mockResolvedValue(new Map([[threadId, { summaryText: 'Supply notes' }]]));
  const first = { ...action, thread_id: threadId };
  const second = { ...first, action_id: 'tool:fixture:2', summary: 'Checked the supplies' };
  mocks.send.mockImplementation(async (path) =>
    new URL(path, serverA).searchParams.has('cursor') ? page([second]) : page([first], 'next')
  );
  renderAudit();
  await screen.findByRole('button', { name: /Read the checklist.*Supply notes/ });
  fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
  await screen.findByRole('button', { name: /Checked the supplies.*Supply notes/ });
  expect(load).toHaveBeenCalledExactlyOnceWith(sessionId, roomId);
});

it('shows Pending for a pending approval in raw mode', async () => {
  mocks.send.mockResolvedValue(
    page([
      {
        ...action,
        category: 'approval',
        source_kind: 'approval',
        status: 'running',
        tool_name: 'gmail_send',
        summary: 'Tool approval requested',
        event_id: '$approval',
      },
    ])
  );
  renderAudit();
  await screen.findByRole('button', { name: /Asked for approval.*Pending/ });
  expect(screen.getByRole('button', { name: 'Review' })).toBeTruthy();
  fireEvent.click(screen.getByRole('switch', { name: 'Show raw records' }));
  expect(
    screen.getByRole('button', { name: /Tool approval requested.*gmail_send.*Pending/ })
  ).toBeTruthy();
  expect(screen.queryByText('Running')).toBeNull();
});

it('uses API presets and lets people see and clear filters while the panel is closed', async () => {
  renderAudit();
  const lastQuery = () => new URL(mocks.send.mock.lastCall?.[0] ?? '', serverA).searchParams;
  await screen.findByRole('button', { name: /Read the checklist/ });
  fireEvent.click(screen.getByRole('button', { name: 'Approvals' }));
  await waitFor(() => expect(lastQuery().get('category')).toBe('approval'));
  fireEvent.click(screen.getByRole('button', { name: 'Writes' }));
  await waitFor(() => expect(lastQuery().get('category')).toBe('external_write'));
  fireEvent.click(screen.getByRole('button', { name: 'Failed' }));
  await waitFor(() => expect(lastQuery().get('status')).toBe('failed'));
  expect(lastQuery().has('category')).toBe(false);
  showFilters();
  expect(filterTrigger('Status').textContent).toBe('Failed');
  chooseFilter('Room', 'Workshop');
  showFilters();
  expect(filtersButton().textContent).toBe('Filters (2)');
  expect(screen.queryByRole('button', { name: 'Room', expanded: false })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'All' }));
  await waitFor(() => expect(lastQuery().get('room_id')).toBe(roomId));
  expect(lastQuery().has('status')).toBe(false);
  expect(filtersButton().textContent).toBe('Filters (1)');
  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
  await waitFor(() => expect([...lastQuery()]).toEqual([['limit', '50']]));
  expect(filtersButton().textContent).toBe('Filters');
});
