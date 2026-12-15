// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  type MatrixClient,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cacheDb from '../event-store/cache/db';
import { forgetRedactedThreadSummaries } from '../event-store/threads/threadSummaryState';
import { ScreenSize, ScreenSizeProvider } from '../lib/hooks/useScreenSize';
import { closeClient } from '../matrix/client/closeClient';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import * as sessionStore from '../matrix/session/useSessionStore';
import { AgentAuditPage } from './AgentAuditPage';
import '../ui/__tests__/kitSetup';
import { action, detail, page, roomId, userId } from './agentAudit.test.shared';

const serverA = 'https://audit.example.test';
const serverB = 'https://second-audit.example.test';
const serverC = 'https://third-audit.example.test';
const mask = {
  summary: '[redacted]',
  redacted_args_preview: null,
  redacted_result_preview: null,
  redacted_error_preview: null,
};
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
vi.unmock('../ui/glass/GlassPrimitives');
vi.mock('focus-trap-react', () => ({
  FocusTrap: ({ children }: { children: ReactNode }) => children,
}));

const listRequests = () =>
  mocks.send.mock.calls.filter(([path]) => path.startsWith('/api/audit/agent-actions?'));

function CurrentPath() {
  return <output aria-label="Current path">{useLocation().pathname}</output>;
}

const makeRoom = (
  mx: MatrixClient,
  id: string,
  name: string,
  membership = 'join',
  space = false
) => {
  const room = new Room(id, mx, userId);
  room.name = name;
  room.updateMyMembership(membership);
  if (space) vi.spyOn(room, 'isSpaceRoom').mockReturnValue(true);
  return room;
};
const clients: ReturnType<typeof createClient>[] = [];
const renderAudit = (rooms?: Room[], screenSize = ScreenSize.Desktop) => {
  const mx = createClient({ baseUrl: 'https://matrix.example.test', userId });
  clients.push(mx);
  vi.spyOn(mx, 'getRooms').mockReturnValue(
    rooms ?? [
      makeRoom(mx, roomId, 'Workshop'),
      makeRoom(mx, '!annex:example.test', 'Annex'),
      makeRoom(mx, '!invite:example.test', 'Invite', 'invite'),
      makeRoom(mx, '!space:example.test', 'Space', 'join', true),
    ]
  );
  vi.spyOn(mx, 'getRoom').mockImplementation(
    (id) => mx.getRooms().find((room) => room.roomId === id) ?? null
  );
  const client = new QueryClient();
  const auditPage = (open = true) => (
    <MemoryRouter initialEntries={['/audit/']}>
      <ScreenSizeProvider value={screenSize}>
        <MatrixClientProvider value={mx}>
          <QueryClientProvider client={client}>
            {open && <AgentAuditPage />}
            <CurrentPath />
          </QueryClientProvider>
        </MatrixClientProvider>
      </ScreenSizeProvider>
    </MemoryRouter>
  );
  const { rerender } = render(auditPage());
  return {
    mx,
    rerender: () => rerender(auditPage()),
    remount: () => {
      rerender(auditPage(false));
      rerender(auditPage());
    },
  };
};

beforeEach(() => {
  mocks.send.mockReset().mockImplementation(async () => page([action]));
  mocks.urls = [serverA];
});
afterEach(() => {
  clients.splice(0).forEach(closeClient);
  vi.useRealTimers();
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
      const left = makeRoom(mx, roomId, 'Workshop', 'leave');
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
  showFilters();
  const openDate = (name: string) => {
    fireEvent.click(filterTrigger(name));
    return within(screen.getByRole('dialog', { name }));
  };
  const applyUntil = (day: number) => {
    const picker = openDate('Until');
    fireEvent.click(picker.getByRole('button', { name: `December ${day}, 2026` }));
    fireEvent.click(picker.getByRole('button', { name: 'Apply' }));
  };
  const lastQuery = () => new URL(mocks.send.mock.lastCall?.[0] ?? '', serverA).searchParams;
  const expectBounds = (since: string | null, until: string | null) =>
    waitFor(() => {
      const query = lastQuery();
      expect([query.get('since'), query.get('until')]).toEqual([since, until]);
    });
  const since = new Date(2026, 11, 2).toISOString();
  const until = new Date(2026, 11, 2, 23, 59).toISOString();
  const sincePicker = openDate('Since');
  fireEvent.click(sincePicker.getByRole('button', { name: 'Next month' }));
  fireEvent.click(sincePicker.getByRole('button', { name: 'Cancel' }));
  expect(mocks.send).toHaveBeenCalledTimes(1);
  const reopened = openDate('Since');
  fireEvent.click(reopened.getByRole('button', { name: 'December 2, 2026' }));
  expect(mocks.send).toHaveBeenCalledTimes(1);
  fireEvent.click(reopened.getByRole('button', { name: 'Apply' }));
  await expectBounds(since, null);

  applyUntil(1);
  const alert = screen.getByRole('alert');
  expect(alert.textContent).toBe('Since must be at or before Until.');
  for (const field of [filterTrigger('Since'), filterTrigger('Until')]) {
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('data-invalid')).toBe('');
    expect(field.getAttribute('aria-describedby')?.split(' ')).toContain(alert.id);
  }
  expect(mocks.send).toHaveBeenCalledTimes(2);

  applyUntil(2);
  await expectBounds(since, until);
  showFilters();
  expect(screen.queryByRole('button', { name: 'Until' })).toBeNull();
  showFilters();
  fireEvent.click(openDate('Until').getByRole('button', { name: 'Clear' }));
  await expectBounds(since, null);
  applyUntil(2);
  await expectBounds(since, until);
  fireEvent.click(openDate('Since').getByRole('button', { name: 'Clear' }));
  await expectBounds(null, until);
  fireEvent.click(screen.getByRole('button', { name: 'Reset filters' }));
  await expectBounds(null, null);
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

it('uses recorded agent IDs rather than room member names', async () => {
  mocks.urls = [serverA, serverB];
  mocks.send.mockImplementation(async (_path, origin) =>
    page([{ ...action, agent_name: origin === serverB ? 'maker_east' : 'maker' }])
  );
  const { mx } = renderAudit();
  const room = mx.getRooms()[0];
  if (!room) throw new Error('Expected a joined room');
  for (const [id, name, origin] of [
    ['@mindroom_maker:example.test', 'Mira', serverA],
    ['@mindroom_maker_east:example.test', 'Scout', serverB],
  ] as const) {
    room.currentState.setStateEvents([
      new MatrixEvent({
        type: 'm.room.member',
        room_id: roomId,
        sender: id,
        state_key: id,
        content: { membership: 'join', displayname: name },
      }),
      new MatrixEvent({
        type: 'io.mindroom.server',
        room_id: roomId,
        sender: id,
        state_key: id,
        content: { api_origin: origin },
      }),
    ]);
  }
  expect(await screen.findByRole('button', { name: /^maker.*Read the checklist/ })).toBeTruthy();
  showFilters();
  chooseFilter('MindRoom server', serverB);
  const otherRow = await screen.findByRole('button', { name: /^maker_east.*Read the checklist/ });
  expect(otherRow).toBeTruthy();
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

it('updates the relative day heading when the open timeline crosses midnight', async () => {
  vi.useFakeTimers();
  try {
    const beforeMidnight = new Date(2026, 11, 1, 23, 59, 30);
    vi.setSystemTime(beforeMidnight);
    mocks.send.mockResolvedValue(page([{ ...action, timestamp: beforeMidnight.toISOString() }]));
    renderAudit();
    await act(() => vi.advanceTimersByTimeAsync(301)); // Settle the search debounce first.
    expect(screen.getByRole('heading', { name: 'Today' })).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(screen.getByRole('heading', { name: 'Yesterday' })).toBeTruthy();
    expect(listRequests()).toHaveLength(1);
  } finally {
    vi.useRealTimers();
  }
});

it('groups adjacent same-request commands across pages', async () => {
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
  const group = await screen.findByRole('button', { name: /ran 2 commands/i });
  expect(group.getAttribute('aria-expanded')).toBe('false');
  expect(within(group).getByText('Completed').classList.contains('visually-hidden')).toBe(true);
  const times = (rows: HTMLElement[]) => rows.map((row) => row.querySelector('time')?.textContent);
  fireEvent.click(group);
  const expandedTimes = times(screen.getAllByRole('button', { name: /ran a command/i }));
  expect(new Set(expandedTimes).size).toBe(2);
  fireEvent.click(screen.getByRole('switch', { name: 'Show every call' }));
  const rawRows = screen.getAllByRole('button', { name: /Tool call completed.*run_shell_command/ });
  expect(times(rawRows)).toEqual(expandedTimes);
  for (const row of rawRows)
    expect(within(row).getByText('Completed').classList.contains('visually-hidden')).toBe(false);
});

it.each(['$thread-root', '$audit-event'])(
  'hides the title and jump when %s is redacted with the audit open',
  async (targetId) => {
    const threadId = '$thread-root';
    const eventId = '$audit-event';
    const rootBody = 'Local thread root';
    const cachedTitle = 'Cached thread title';
    const title = targetId === threadId ? rootBody : cachedTitle;
    if (targetId === eventId) {
      vi.spyOn(sessionStore, 'useActiveSession').mockReturnValue({
        sessionId: 'audit-redaction',
        baseUrl: 'https://matrix.example.test',
        userId,
        deviceId: 'TEST',
        accessToken: '',
        lastUsedAt: 0,
      });
      vi.spyOn(cacheDb, 'loadCachedThreadSummaries').mockResolvedValue(
        new Map([[threadId, { summaryText: cachedTitle }]])
      );
    }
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
          content: { msgtype: 'm.text', body: rootBody },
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
    expect(screen.getByRole('button', { name: 'Thread' })).toBeTruthy();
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
    expect(screen.queryByRole('button', { name: 'Thread' })).toBeNull();
    expect(screen.getByRole('button', { name: /Read the checklist/ })).toBeTruthy();
    expect(mocks.send).toHaveBeenCalledOnce();
  }
);

it.each(['$cached-root', '$unloaded-target'])(
  'withdraws cached context and both jumps after an unplaced redaction of %s',
  async (targetId) => {
    const threadId = '$cached-root';
    const sessionId = `audit-unplaced-${targetId}`;
    const title = 'Title loaded only from the cache';
    const record = { ...action, thread_id: threadId, event_id: '$unloaded-target' };
    vi.spyOn(sessionStore, 'useActiveSession').mockReturnValue({
      sessionId,
      baseUrl: 'https://matrix.example.test',
      userId,
      deviceId: 'TEST',
      accessToken: '',
      lastUsedAt: 0,
    });
    vi.spyOn(cacheDb, 'loadCachedThreadSummaries').mockResolvedValue(
      new Map([[threadId, { summaryText: title }]])
    );
    let serverMasked = false;
    mocks.send.mockImplementation(async (path) =>
      path.startsWith('/api/audit/agent-actions/')
        ? Response.json({ ...detail, ...record, ...(serverMasked ? mask : {}) })
        : page([serverMasked ? { ...record, ...mask } : record])
    );
    const { mx, remount } = renderAudit();
    const room = mx.getRoom(roomId);
    if (!room) throw new Error('Expected a joined room');
    const openDetail = () =>
      fireEvent.click(screen.getByRole('button', { name: /Read the checklist/ }));
    const dialog = () => within(screen.getByRole('dialog', { name: 'Action detail' }));
    const detailJump = () => dialog().queryByRole('button', { name: 'Open thread' });
    await screen.findByText(title);
    expect(screen.getByRole('button', { name: 'Thread' })).toBeTruthy();
    openDetail();
    await dialog().findByText('Metadata');
    expect(detailJump()).toBeTruthy();

    expect(room.findEventById(targetId)).toBeUndefined();
    // Use the engine's cache notification directly: no SDK copy of the target was loaded.
    serverMasked = true;
    act(() => forgetRedactedThreadSummaries(sessionId, roomId, new Set([targetId])));
    expect.soft(detailJump()).toBeNull();
    fireEvent.click(dialog().getByRole('button', { name: 'Close action detail' }));
    expect.soft(screen.queryByText(title)).toBeNull();
    expect.soft(screen.queryByRole('button', { name: 'Thread' })).toBeNull();
    openDetail();
    await dialog().findByText('Metadata');
    expect(detailJump()).toBeNull();

    const beforeRemount = listRequests().length;
    remount();
    await waitFor(() => expect(listRequests()).toHaveLength(beforeRemount + 1));
    await screen.findByRole('button', { name: /Action redacted/ });
    expect(screen.queryByText(title)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Thread' })).toBeNull();
  }
);

it('refreshes stale audit rows once when detail is newly masked by the server', async () => {
  const threadId = '$old-thread';
  const title = 'Cached title of the old thread';
  const first = { ...action, thread_id: threadId, event_id: '$first' };
  const related = {
    ...first,
    action_id: 'tool:fixture:related',
    event_id: '$related',
    summary: 'Read the supplies list',
  };
  vi.spyOn(sessionStore, 'useActiveSession').mockReturnValue({
    sessionId: 'audit-newly-masked',
    baseUrl: 'https://matrix.example.test',
    userId,
    deviceId: 'TEST',
    accessToken: '',
    lastUsedAt: 0,
  });
  vi.spyOn(cacheDb, 'loadCachedThreadSummaries').mockResolvedValue(
    new Map([[threadId, { summaryText: title }]])
  );
  let serverMasked = false;
  mocks.send.mockImplementation(async (path) => {
    if (!path.startsWith('/api/audit/agent-actions/'))
      return page([first, related].map((row) => (serverMasked ? { ...row, ...mask } : row)));
    const record = path.endsWith(encodeURIComponent(related.action_id)) ? related : first;
    return Response.json({ ...detail, ...record, ...(serverMasked ? mask : {}) });
  });

  renderAudit();
  const dialog = () => within(screen.getByRole('dialog', { name: 'Action detail' }));
  const close = () =>
    fireEvent.click(dialog().getByRole('button', { name: 'Close action detail' }));
  fireEvent.click(await screen.findByRole('button', { name: /Read the supplies list/ }));
  await dialog().findByText('Metadata');
  close();
  expect(await screen.findAllByText(title)).toHaveLength(2);
  expect(screen.getAllByRole('button', { name: 'Thread' })).toHaveLength(2);
  expect(listRequests()).toHaveLength(1);

  // The journal now masks the root that both actions cite, without a local SDK signal.
  serverMasked = true;
  fireEvent.click(screen.getByRole('button', { name: /Read the checklist/ }));
  await dialog().findByRole('heading', { name: 'Action redacted' });
  expect(dialog().queryByRole('button', { name: 'Open thread' })).toBeNull();
  close();

  const maskedRows = await screen.findAllByRole('button', { name: /Action redacted/ });
  expect(maskedRows).toHaveLength(2);
  expect(screen.queryByText(title)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Thread' })).toBeNull();
  expect(listRequests()).toHaveLength(2);
});

it('supersedes open detail when a pending search masks the same action', async () => {
  let finishSearch: (response: Response) => void = () => undefined;
  const searchResult = new Promise<Response>((resolve) => {
    finishSearch = resolve;
  });
  mocks.send.mockImplementation(async (path) => {
    if (path.startsWith('/api/audit/agent-actions/')) return Response.json(detail);
    if (path.includes('q=')) return searchResult;
    return page([action]);
  });
  renderAudit();
  const row = await screen.findByRole('button', { name: /Read the checklist/ });
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search activity' }), {
    target: { value: 'workshop' },
  });
  fireEvent.click(row);
  const dialog = within(screen.getByRole('dialog', { name: 'Action detail' }));
  const jump = () => dialog.queryByRole('button', { name: 'Jump to room / message' });
  await dialog.findByText('Metadata');
  expect(jump()).toBeTruthy();
  await waitFor(() => expect(listRequests().at(-1)?.[0]).toContain('q=workshop'));
  finishSearch(page([{ ...action, ...mask }]));
  await screen.findByRole('button', { name: /Action redacted/ });
  expect(dialog.getByRole('heading', { name: 'Action redacted' })).toBeTruthy();
  expect(dialog.queryByText('Metadata')).toBeNull();
  expect(jump()).toBeNull();
});

it('repaints a loaded thread title when its root decrypts while the audit is open', async () => {
  const root = new MatrixEvent({
    event_id: '$encrypted-root',
    type: 'm.room.encrypted',
    room_id: roomId,
    sender: userId,
    content: {},
  });
  const title = 'Decrypted thread title';
  mocks.send.mockResolvedValue(page([{ ...action, thread_id: '$encrypted-root' }]));
  const { mx } = renderAudit();
  mx.reEmitter.reEmit(root, [MatrixEventEvent.Decrypted]);
  await mx.getRoom(roomId)?.addLiveEvents([root], { addToState: false });
  await screen.findByRole('button', { name: /Read the checklist/ });
  expect(screen.queryByText(title)).toBeNull();
  await act(() =>
    root.attemptDecryption({
      decryptEvent: async () => ({
        clearEvent: { type: 'm.room.message', content: { msgtype: 'm.text', body: title } },
      }),
    } as never)
  );
  expect(screen.getByText(title)).toBeTruthy();
});

it('withdraws a bundled edit from the title while the audit is open', async () => {
  const rootId = '$root';
  const editId = '$edit';
  const original = 'Original thread title';
  const edited = 'Edited thread title';
  mocks.send.mockResolvedValue(page([{ ...action, thread_id: rootId, event_id: rootId }]));
  const { mx } = renderAudit();
  const room = mx.getRoom(roomId);
  if (!room) throw new Error('Expected a joined room');
  const edit = {
    event_id: editId,
    type: 'm.room.message',
    room_id: roomId,
    sender: userId,
    origin_server_ts: 101,
    content: {
      msgtype: 'm.text',
      body: `* ${edited}`,
      'm.new_content': { msgtype: 'm.text', body: edited },
      'm.relates_to': { rel_type: RelationType.Replace, event_id: rootId },
    },
  };
  const root = new MatrixEvent({
    event_id: rootId,
    type: 'm.room.message',
    room_id: roomId,
    sender: userId,
    origin_server_ts: 100,
    content: { msgtype: 'm.text', body: original },
    unsigned: { 'm.relations': { [RelationType.Replace]: edit } },
  });
  root.makeReplaced(new MatrixEvent(edit));
  mx.reEmitter.reEmit(root, [MatrixEventEvent.Replaced]);
  const roomRedaction = vi.fn();
  room.on(RoomEvent.Redaction, roomRedaction);
  await room.addLiveEvents([root], { addToState: false });
  expect(room.findEventById(editId)).toBeUndefined();
  await screen.findByText(edited);

  await act(() =>
    room.addLiveEvents(
      [
        new MatrixEvent({
          event_id: '$redaction',
          type: 'm.room.redaction',
          room_id: roomId,
          sender: userId,
          origin_server_ts: 102,
          redacts: editId,
          content: { redacts: editId },
        }),
      ],
      { addToState: false }
    )
  );
  expect(roomRedaction).not.toHaveBeenCalled();
  expect(root.replacingEvent()).toBeNull();
  expect(screen.queryByText(edited)).toBeNull();
  expect(screen.getByText(original)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thread' })).toBeTruthy();
});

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

it('shows Pending for a pending approval even when showing every call', async () => {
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
  fireEvent.click(screen.getByRole('switch', { name: 'Show every call' }));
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
